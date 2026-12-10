CREATE TABLE IF NOT EXISTS demo_messages (id INTEGER PRIMARY KEY, message TEXT NOT NULL);
--> statement-breakpoint
INSERT OR IGNORE INTO demo_messages (id, message) VALUES (1, 'Hello from D1');
