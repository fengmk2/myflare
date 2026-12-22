//! Dashboard counters and persisted, per-app traffic and resource trends.
mod process;
#[cfg(test)]
mod tests;

pub use process::resources;

use crate::now;
use anyhow::{bail, Result};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
const WINDOW: usize = 30;

fn align(at: i64, step: i64) -> i64 {
    at.div_euclid(step) * step
}

fn window(range: &str) -> Result<(i64, i64)> {
    Ok(match range {
        "5m" => (MINUTE, 5),
        "15m" => (MINUTE, 15),
        "30m" => (MINUTE, 30),
        "1h" => (MINUTE, 60),
        "24h" => (15 * MINUTE, 96),
        "7d" => (HOUR, 168),
        "30d" => (6 * HOUR, 120),
        _ => bail!("Invalid time window"),
    })
}

#[derive(Default)]
struct Traffic {
    requests: i64,
    errors: i64,
    elapsed: f64,
}

impl Traffic {
    fn add(&mut self, requests: i64, errors: i64, elapsed: f64) {
        self.requests += requests;
        self.errors += errors;
        self.elapsed += elapsed;
    }

    fn average(&self) -> Option<f64> {
        (self.requests != 0).then(|| self.elapsed / self.requests as f64)
    }
}

#[derive(Default)]
struct Session {
    totals: Traffic,
    last: Option<i64>,
    minutes: [(i64, i64); WINDOW],
}

#[derive(Default)]
struct Counters {
    session: Session,
    // Only unwritten minute deltas. These survive session resets and failed commits.
    pending: BTreeMap<i64, Traffic>,
}

#[derive(Default)]
struct Bucket {
    traffic: Traffic,
    cpu: f64,
    cpu_samples: i64,
    rss: i64,
    rss_samples: i64,
}

impl Bucket {
    fn point(self, at: i64) -> Value {
        json!({
            "at": at,
            "requests": self.traffic.requests,
            "errors": self.traffic.errors,
            "avgMs": self.traffic.average(),
            "cpuPercent": (self.cpu_samples > 0).then(|| self.cpu / self.cpu_samples as f64),
            "rssKiB": (self.rss_samples > 0).then(|| self.rss as f64 / self.rss_samples as f64),
        })
    }
}

pub struct Metrics {
    by_app: HashMap<String, Counters>,
}

impl Metrics {
    pub fn new(db: &Connection) -> Result<Self> {
        // Keep the existing 0.10.2 layout. @gateway is outside the app namespace.
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS app_trends (
                name TEXT NOT NULL,
                appName TEXT GENERATED ALWAYS AS (NULLIF(name, '@gateway')) VIRTUAL
                  REFERENCES apps(name) ON DELETE CASCADE,
                resolution INTEGER NOT NULL, at INTEGER NOT NULL,
                requests INTEGER NOT NULL, errors INTEGER NOT NULL, elapsed REAL NOT NULL,
                cpu REAL NOT NULL, cpuSamples INTEGER NOT NULL, rss INTEGER NOT NULL, rssSamples INTEGER NOT NULL,
                PRIMARY KEY(name, resolution, at)
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS app_trends_expiry ON app_trends(resolution, at);",
        )?;
        process::init_clocks();
        Ok(Self {
            by_app: HashMap::new(),
        })
    }

    pub fn record(&mut self, name: &str, status: u16, elapsed_ms: f64) {
        self.record_at(name, status, elapsed_ms, now());
    }

    fn record_at(&mut self, name: &str, status: u16, elapsed_ms: f64, time: i64) {
        // Avoid allocating a hostname on every request.
        let counters = match self.by_app.get_mut(name) {
            Some(c) => c,
            None => self.by_app.entry(name.to_owned()).or_default(),
        };
        let failed = i64::from((500..600).contains(&status));
        let minute = align(time, MINUTE);
        let session = &mut counters.session;
        session.last = Some(time);
        session.totals.add(1, failed, elapsed_ms);
        let slot = &mut session.minutes[(minute / MINUTE) as usize % WINDOW];
        if slot.0 != minute {
            *slot = (minute, 0);
        }
        slot.1 += 1;
        counters
            .pending
            .entry(minute)
            .or_default()
            .add(1, failed, elapsed_ms);
        if counters.pending.len() > 60 {
            counters.pending.pop_first();
        }
    }

    pub fn snapshot(&self, name: &str) -> Value {
        self.snapshot_at(name, now())
    }

    fn snapshot_at(&self, name: &str, time: i64) -> Value {
        let empty = Session::default();
        let session = self.by_app.get(name).map(|c| &c.session).unwrap_or(&empty);
        let last = align(time, MINUTE);
        let minutes = std::array::from_fn::<_, WINDOW, _>(|i| {
            let at = last - (WINDOW - 1 - i) as i64 * MINUTE;
            let (timestamp, count) = session.minutes[(at / MINUTE) as usize % WINDOW];
            if timestamp == at {
                count
            } else {
                0
            }
        });
        json!({
            "requests": session.totals.requests,
            "errors": session.totals.errors,
            "sockets": 0,
            "lastRequestAt": session.last,
            "avgMs": session.totals.average(),
            "minutes": minutes
        })
    }

    pub fn reset(&mut self, name: &str) {
        if let Some(counters) = self.by_app.get_mut(name) {
            counters.session = Session::default();
        }
    }

    pub fn remove(&mut self, name: &str) {
        self.by_app.remove(name);
    }

    pub fn flush(&mut self, db: &Connection, resources: &HashMap<String, Value>) -> Result<()> {
        self.flush_at(db, resources, now())
    }

    fn flush_at(
        &mut self,
        db: &Connection,
        resources: &HashMap<String, Value>,
        time: i64,
    ) -> Result<()> {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
        {
            // A sample from an application removed during the process scan must
            // not prevent a flush for the remaining applications.
            let mut write = tx.prepare_cached(
                "INSERT INTO app_trends (name,resolution,at,requests,errors,elapsed,cpu,cpuSamples,rss,rssSamples)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7,0), ?7 IS NOT NULL, COALESCE(?8,0), ?8 IS NOT NULL
                 WHERE ?1 = '@gateway' OR EXISTS (SELECT 1 FROM apps WHERE name = ?1)
                 ON CONFLICT(name, resolution, at) DO UPDATE SET
                   requests = requests + excluded.requests, errors = errors + excluded.errors,
                   elapsed = elapsed + excluded.elapsed,
                   cpu = cpu + excluded.cpu, cpuSamples = cpuSamples + excluded.cpuSamples,
                   rss = rss + excluded.rss, rssSamples = rssSamples + excluded.rssSamples",
            )?;
            for (unit, retention) in [(MINUTE, DAY), (HOUR, 30 * DAY)] {
                let first = align(time, unit) + unit - retention;
                tx.execute(
                    "DELETE FROM app_trends WHERE resolution = ? AND at < ?",
                    [unit, first],
                )?;
                for (name, counters) in &self.by_app {
                    for (&at, row) in counters.pending.range(first..=time) {
                        write.execute(params![
                            name,
                            unit,
                            align(at, unit),
                            row.requests,
                            row.errors,
                            row.elapsed,
                            None::<f64>,
                            None::<i64>
                        ])?;
                    }
                }
                for (name, sample) in resources {
                    let at = sample["sampledAt"].as_i64().unwrap_or(time);
                    let cpu = sample["cpuPercent"].as_f64();
                    let rss = sample["rssKiB"].as_i64();
                    if at >= first && at <= time && (cpu.is_some() || rss.is_some()) {
                        write.execute(params![name, unit, align(at, unit), 0, 0, 0., cpu, rss])?;
                    }
                }
            }
        }
        tx.commit()?;
        for counters in self.by_app.values_mut() {
            counters.pending.clear();
        }
        Ok(())
    }

    pub fn trends(&self, db: &Connection, name: &str, range: &str) -> Result<Value> {
        self.trends_at(db, name, range, now())
    }

    fn trends_at(&self, db: &Connection, name: &str, range: &str, time: i64) -> Result<Value> {
        let (step, count) = window(range)?;
        let first = align(time, step) - (count - 1) * step;
        let mut buckets = BTreeMap::<i64, Bucket>::new();
        let mut query = db.prepare_cached(
            "SELECT at - at % ?1 AS bucket, SUM(requests), SUM(errors), SUM(elapsed),
                    SUM(cpu), SUM(cpuSamples), SUM(rss), SUM(rssSamples)
               FROM app_trends WHERE name = ?2 AND resolution = ?3 AND at BETWEEN ?4 AND ?5
              GROUP BY bucket",
        )?;
        // Even in a 30-day view, use minute rows for the open hour. This avoids
        // counting future minutes in an hourly roll-up after a clock rollback.
        let split = if step >= HOUR {
            align(time, HOUR)
        } else {
            first
        };
        for (unit, from, to) in [(HOUR, first, split - 1), (MINUTE, split, time)] {
            if from > to {
                continue;
            }
            let mut rows = query.query(params![step, name, unit, from, to])?;
            while let Some(row) = rows.next()? {
                let b = buckets.entry(row.get(0)?).or_default();
                b.traffic.add(row.get(1)?, row.get(2)?, row.get(3)?);
                b.cpu += row.get::<_, f64>(4)?;
                b.cpu_samples += row.get::<_, i64>(5)?;
                b.rss += row.get::<_, i64>(6)?;
                b.rss_samples += row.get::<_, i64>(7)?;
            }
        }
        if let Some(counters) = self.by_app.get(name) {
            for (&at, row) in counters.pending.range(first..=time) {
                buckets.entry(align(at, step)).or_default().traffic.add(
                    row.requests,
                    row.errors,
                    row.elapsed,
                );
            }
        }
        let points: Vec<_> = buckets.into_iter().map(|(at, b)| b.point(at)).collect();
        Ok(
            json!({"name": name, "now": time, "range": range, "count": count, "stepMs": step, "points": points}),
        )
    }
}
