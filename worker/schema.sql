-- one row per ride per day, kept up to date by every live check (Berlin wall-clock times)
CREATE TABLE IF NOT EXISTS rides (
  day TEXT NOT NULL,        -- YYYY-MM-DD
  dir TEXT NOT NULL,        -- am (home → work) | pm (work → home)
  line TEXT NOT NULL,
  stop TEXT NOT NULL,       -- where the ride starts
  plan TEXT NOT NULL,       -- planned departure HH:MM
  delay INTEGER NOT NULL,   -- last seen delay, i.e. closest to departure
  worst INTEGER NOT NULL,   -- largest delay seen
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, dir, line, stop, plan)
) WITHOUT ROWID;
