use super::*;

const T: i64 = 20_000 * DAY + 10 * HOUR + 15 * MINUTE + 500;

fn fixture() -> Result<(Connection, Metrics)> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE apps(name TEXT PRIMARY KEY);
         INSERT INTO apps VALUES ('one'), ('two'), ('gateway');",
    )?;
    let metrics = Metrics::new(&db)?;
    Ok((db, metrics))
}

#[test]
fn session_rolls_over_and_resets_independently_of_history() -> Result<()> {
    let (db, mut metrics) = fixture()?;
    metrics.record_at("one", 500, 20., T);
    metrics.record_at("one", 404, 10., T);
    metrics.record_at("one", 101, 30., T + 2 * MINUTE);
    metrics.record_at("two", 599, 30., T);
    let view = metrics.snapshot_at("one", T + 2 * MINUTE);
    assert_eq!(view["requests"], 3);
    assert_eq!(view["errors"], 1);
    assert_eq!(view["avgMs"], 20.);
    assert_eq!(view["lastRequestAt"], T + 2 * MINUTE);
    assert_eq!(view["minutes"][27], 2);
    assert_eq!(view["minutes"][28], 0);
    assert_eq!(view["minutes"][29], 1);
    let view = metrics.snapshot_at("one", T + 30 * MINUTE);
    assert_eq!(view["minutes"][1], 1);
    assert_eq!(view["minutes"][29], 0);
    assert_eq!(
        metrics.snapshot_at("one", T + HOUR)["minutes"],
        json!(vec![0; 30])
    );
    metrics.reset("one");
    assert_eq!(metrics.snapshot("one")["requests"], 0);
    assert!(metrics.snapshot("one")["avgMs"].is_null());
    assert_eq!(
        metrics.trends_at(&db, "one", "24h", T + 2 * MINUTE)?["points"][0]["requests"],
        3
    );
    metrics.remove("one");
    assert_eq!(
        metrics.trends_at(&db, "one", "24h", T + 2 * MINUTE)?["points"],
        json!([])
    );
    assert_eq!(metrics.snapshot("two")["requests"], 1);
    Ok(())
}

#[test]
fn every_window_has_exact_aligned_edges_and_observed_buckets_only() -> Result<()> {
    for range in ["5m", "15m", "30m", "1h", "24h", "7d", "30d"] {
        let (db, mut metrics) = fixture()?;
        let (step, count) = window(range)?;
        let end = align(T, step);
        let first = end - (count - 1) * step;
        for time in [first - 1, first, T, T + MINUTE] {
            metrics.record_at("one", 200, 10., time);
        }
        let pending = metrics.trends_at(&db, "one", range, T)?;
        assert_eq!(pending["count"], count);
        assert_eq!(pending["stepMs"], step);
        assert_eq!(pending["points"].as_array().unwrap().len(), 2);
        for (i, at) in [first, end].into_iter().enumerate() {
            assert_eq!(
                pending["points"][i],
                json!({
                    "at": at, "requests": 1, "errors": 0, "avgMs": 10., "rssKiB": null, "cpuPercent": null
                })
            );
        }
        metrics.flush_at(&db, &HashMap::new(), T)?;
        assert_eq!(metrics.trends_at(&db, "one", range, T)?, pending);
    }
    assert!(window("1d").is_err());
    Ok(())
}

#[test]
fn sums_traffic_and_weights_averages_across_restarts_and_open_hours() -> Result<()> {
    let (db, mut metrics) = fixture()?;
    let mut samples = HashMap::new();
    metrics.record_at("one", 200, 10., T - HOUR);
    samples.insert("one".to_owned(), json!({"cpuPercent":0,"rssKiB":12}));
    metrics.flush_at(&db, &samples, T - HOUR)?;
    let mut reopened = Metrics::new(&db)?;
    samples.insert("one".to_owned(), json!({"cpuPercent":30,"rssKiB":21}));
    reopened.flush_at(&db, &samples, T)?;
    for status in [200, 200, 503] {
        reopened.record_at("one", status, 30., T);
    }
    let pending = reopened.trends_at(&db, "one", "30d", T)?;
    assert_eq!(
        pending["points"],
        json!([{
            "at": align(T, 6 * HOUR), "requests": 4, "errors": 1, "avgMs": 25.,
            "cpuPercent": 15., "rssKiB": 16.5
        }])
    );
    reopened.flush_at(&db, &HashMap::new(), T)?;
    reopened.record_at("one", 201, 87., T + MINUTE);
    reopened.flush_at(&db, &samples, T + MINUTE)?;
    // Exclude future minutes after a small clock rollback.
    assert_eq!(reopened.trends_at(&db, "one", "30d", T)?, pending);
    let after = reopened.trends_at(&db, "one", "30d", T + HOUR)?;
    assert_eq!(after["points"][0]["requests"], 5);
    assert_eq!(after["points"][0]["cpuPercent"], 20.);
    Ok(())
}

#[test]
fn admin_is_separate_and_deleted_apps_cannot_return_via_late_samples() -> Result<()> {
    let (db, mut metrics) = fixture()?;
    metrics.record("@gateway", 200, 3.);
    metrics.record("gateway", 501, 7.);
    metrics.flush(&db, &HashMap::new())?;
    assert_eq!(
        metrics.trends(&db, "gateway", "24h")?["points"][0]["errors"],
        1
    );
    db.execute("DELETE FROM apps", [])?;
    metrics.remove("gateway");
    let late = HashMap::from([("gateway".to_owned(), json!({"cpuPercent":15,"rssKiB":432}))]);
    metrics.flush(&db, &late)?;
    db.execute("INSERT INTO apps VALUES ('gateway')", [])?;
    let reopened = Metrics::new(&db)?;
    assert_eq!(reopened.trends(&db, "gateway", "30d")?["points"], json!([]));
    assert_eq!(
        reopened.trends(&db, "@gateway", "30d")?["points"][0]["requests"],
        1
    );
    Ok(())
}

#[test]
fn atomic_writes_bound_unflushed_traffic_and_expire_both_resolutions() -> Result<()> {
    let (db, mut metrics) = fixture()?;
    db.execute_batch(
        "CREATE TRIGGER full BEFORE INSERT ON app_trends WHEN NEW.resolution = 3600000
                      BEGIN SELECT RAISE(ABORT, 'full'); END;",
    )?;
    for i in 0..62 {
        metrics.record_at("one", 200, 0., T - i * MINUTE);
    }
    let count = || {
        db.query_row("SELECT COUNT(*) FROM app_trends", [], |row| {
            row.get::<_, i64>(0)
        })
    };
    assert!(metrics.flush_at(&db, &HashMap::new(), T).is_err());
    assert_eq!(count()?, 0);
    assert_eq!(metrics.by_app["one"].pending.len(), 60);
    db.execute("DROP TRIGGER full", [])?;
    metrics.flush_at(&db, &HashMap::new(), T)?;
    assert_eq!(count()?, 62); // 60 minutes span two hours
    metrics.flush_at(&db, &HashMap::new(), T + DAY)?;
    assert_eq!(count()?, 2);
    metrics.flush_at(&db, &HashMap::new(), T + 30 * DAY)?;
    assert_eq!(count()?, 0);
    Ok(())
}
