'''
db.py — SQLite storage for sensor readings, on the Pi.

Long-format schema (ts, node_id, sensor_type, key, value), matching the
`readings` table created in the SQLite migration's first step.

Not wired into the live system yet — this module is standalone so it can
be tested on its own with fake packets before touching
communication_indoor.py's BatchReceiver.
'''

import sqlite3
import threading
from pathlib import Path

DB_FILE = Path(__file__).parent / "sensors.db"

# Packet keys that are metadata, not sensor readings — never turned into rows.
_META_KEYS = {"t", "q", "n", "ts"}


def get_connection():
    '''
    Open a connection to sensors.db. Call this once per process (e.g. once
    at startup in radio_nodes.py) and reuse the connection — don't open a fresh
    one per packet.
    '''
    return sqlite3.connect(DB_FILE)


def _rows_for_packet(packet):
    '''
    Turn one packet dict into a list of (ts, node_id, sensor_type, key, value)
    tuples, ready for an INSERT. Returns [] if the packet is missing required
    fields or has no usable numeric values.
    '''
    ts          = packet.get("ts")
    node_id     = packet.get("n")
    sensor_type = packet.get("t")

    if ts is None or node_id is None or sensor_type is None:
        print(f"[DB] Skipping packet missing ts/n/t: {packet}")
        return []

    rows = []
    for key, value in packet.items():
        if key in _META_KEYS:
            continue
        if not isinstance(value, (int, float)):
            print(f"[DB] Skipping non-numeric field {key!r}={value!r} "
                  f"in {sensor_type} packet")
            continue
        rows.append((ts, node_id, sensor_type, key, float(value)))

    return rows


def insert_packet(conn, packet):
    '''Insert one packet's readings and commit immediately.'''
    rows = _rows_for_packet(packet)
    if not rows:
        return
    conn.executemany(
        "INSERT INTO readings (ts, node_id, sensor_type, key, value) "
        "VALUES (?, ?, ?, ?, ?)",
        rows,
    )
    conn.commit()


def insert_batch(conn, packets):
    '''
    Insert a whole batch of packets (e.g. everything BatchReceiver just
    flushed) in a single transaction — one commit for the group rather
    than one per packet, since they arrived together.
    '''
    rows = []
    for pkt in packets:
        rows.extend(_rows_for_packet(pkt))
    if not rows:
        return
    conn.executemany(
        "INSERT INTO readings (ts, node_id, sensor_type, key, value) "
        "VALUES (?, ?, ?, ?, ?)",
        rows,
    )
    conn.commit()


# Without these, every time-window query reads the whole table: ~5 s each on a
# Pi 3B by December 2026, and a page load makes several at once.
#   readings_ts     — "the last N minutes" across every sensor (the cards)
#   readings_series — one node's sensor over a window (the analysis panel)
INDEXES = {
    "readings_ts":     "ts",
    "readings_series": "node_id, sensor_type, ts",
}


def missing_indexes(conn):
    '''Which of INDEXES sensors.db doesn't have yet.'''
    have = {row[1] for row in conn.execute("PRAGMA index_list(readings)")}
    return [name for name in INDEXES if name not in have]


def create_indexes(conn):
    '''Build any of INDEXES that are missing; returns their names. On a big
    table this takes a while and holds the database's write lock throughout,
    so run it with the services that write stopped (deploy/install.sh does).'''
    made = []
    for name in missing_indexes(conn):
        conn.execute(f"CREATE INDEX IF NOT EXISTS {name} ON readings ({INDEXES[name]})")
        conn.commit()
        made.append(name)
    return made


def field_coverage(conn, fields, start, end=None, hours=False):
    '''Which of fields ((node_id, sensor_type, key) tuples) have a reading
    between start and end (ISO strings; end None = now), as
    {(node_id, sensor_type, key): {"has": bool, "hours": int}}.

    hours=True also counts the distinct clock hours with a reading (one pass
    over the window's rows through readings_ts: meant for a day or two, not
    a month). Otherwise each field is a single lookup in readings_series.'''
    end = end or "9999"
    out = {f: {"has": False} for f in fields}
    if hours:
        for n, t, k, count in conn.execute(
                "SELECT node_id, sensor_type, key, COUNT(DISTINCT substr(ts, 1, 13)) FROM readings "
                "WHERE ts >= ? AND ts <= ? GROUP BY node_id, sensor_type, key", (start, end)):
            if (n, t, k) in out:
                out[(n, t, k)] = {"has": True, "hours": count}
        for f, cov in out.items():
            cov.setdefault("hours", 0)
        return out
    for n, t, k in fields:
        row = conn.execute(
            "SELECT 1 FROM readings WHERE node_id = ? AND sensor_type = ? AND ts >= ? AND ts <= ? "
            "AND key = ? LIMIT 1", (n, t, start, end, k)).fetchone()
        out[(n, t, k)]["has"] = row is not None
    return out


def latest_rowid(conn):
    '''The newest row's rowid: a cursor for "what's been added since"
    (rows are only ever appended, so a higher rowid is a newer row).'''
    return conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM readings").fetchone()[0]


def latest_value(conn, node_id, sensor_type, key, since, recent_rows=20000):
    '''node_id's newest sensor_type/key reading taken at or after since (an
    ISO timestamp), or None. Only the last recent_rows rows are searched
    (anything that recent is near the end, and it stays quick on a Pi whose
    database doesn't have INDEXES yet).'''
    row = conn.execute(
        "SELECT value FROM readings WHERE rowid > (SELECT COALESCE(MAX(rowid), 0) FROM readings) - ? "
        "AND node_id = ? AND sensor_type = ? AND key = ? AND ts >= ? ORDER BY ts DESC LIMIT 1",
        (recent_rows, node_id, sensor_type, key, since)).fetchone()
    return row[0] if row else None


def query_readings(conn, minutes=None, start=None, end=None,
                    sensor_type=None, node_id=None, after=None, upto=None):
    '''
    Query the readings table with optional filters, returning raw long-format
    rows as (ts, node_id, sensor_type, key, value) tuples, oldest first.

    minutes       — if given, only rows from the last N minutes (uses SQLite's
                     own clock via `datetime('now', '-N minutes')`, not Python's,
                     so results are consistent even if this call takes a moment).
    start, end    — ISO-8601 strings; alternative to `minutes` for an explicit
                     time range. Ignored if `minutes` is given.
    sensor_type   — e.g. "uv", "s2". None = all types.
    node_id       — None = all nodes.

    after, upto   — rowids (see latest_rowid()): only rows added after `after`,
                     up to and including `upto`. A fast way to fetch just
                     what's new, whatever its timestamp.

    minutes and start/end are mutually exclusive on purpose — pass one or the
    other, not both, to avoid ambiguous overlapping ranges.
    '''
    clauses = []
    params  = []

    if minutes is not None:
        # Stored timestamps have a "T" ("2026-10-11T12:00:00"); compared as
        # text against datetime()'s "2026-10-11 12:00:00" every reading from
        # today would count as recent, since "T" sorts after a space.
        clauses.append("ts >= strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', ?)")
        params.append(f"-{int(minutes)} minutes")
    else:
        if start is not None:
            clauses.append("ts >= ?")
            params.append(start)
        if end is not None:
            clauses.append("ts <= ?")
            params.append(end)

    if sensor_type is not None:
        clauses.append("sensor_type = ?")
        params.append(sensor_type)

    if node_id is not None:
        clauses.append("node_id = ?")
        params.append(node_id)

    if after is not None:
        clauses.append("rowid > ?")
        params.append(int(after))
    if upto is not None:
        clauses.append("rowid <= ?")
        params.append(int(upto))

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    query = f"SELECT ts, node_id, sensor_type, key, value FROM readings {where_sql} ORDER BY ts ASC"

    cursor = conn.execute(query, params)
    return cursor.fetchall()


def get_available_fields(conn, after=0):
    '''
    Return every (node_id, sensor_type, key) combination that has ever
    logged at least one row, as a list of {"node_id": ..., "sensor_type":
    ..., "key": ...} dicts. A cheap presence check — used so the dashboard's
    analysis panel only offers each node the fields it actually has (the
    same sensor type can exist on several nodes; pw3 was never wired up),
    without pulling any actual reading data to figure that out.

    after: only look at rows added after this rowid (a full scan takes ~20 s
    on a Pi 3B once the table is big; flask_api.py keeps the answer and only
    looks at new rows after that).
    '''
    cursor = conn.execute("SELECT DISTINCT node_id, sensor_type, key FROM readings WHERE rowid > ?",
                          (int(after),))
    return [{"node_id": n, "sensor_type": t, "key": k} for n, t, k in cursor.fetchall()]


class AvailableFields:
    '''get_available_fields(), kept: the first call scans the whole table
    (slow once it's big), later ones only the rows added since. Safe to share
    between threads; a caller arriving mid-scan waits for it.'''

    def __init__(self):
        self._lock = threading.Lock()
        self._fields = set()
        self._rowid = 0

    def get(self, conn):
        with self._lock:
            upto = latest_rowid(conn)
            if upto > self._rowid:
                self._fields.update((f["node_id"], f["sensor_type"], f["key"])
                                    for f in get_available_fields(conn, after=self._rowid))
                self._rowid = upto
            return [{"node_id": n, "sensor_type": t, "key": k}
                    for n, t, k in sorted(self._fields, key=lambda f: tuple(map(str, f)))]


def pivot_to_packets(rows):
    '''
    Turn long-format rows (ts, node_id, sensor_type, key, value) back into
    packet-shaped dicts, e.g. {"t": "uv", "n": 1, "ts": "...", "lux": 967.2,
    "uvi": 0.13, "uv": 3.0} — same shape as lines in data_from_pico.txt, so
    existing dashboard rendering code doesn't need to change.

    Rows are grouped by (ts, node_id, sensor_type); order of packets in the
    output follows first-appearance order of each group in `rows`.
    '''
    packets = {}
    order = []

    for ts, node_id, sensor_type, key, value in rows:
        group_key = (ts, node_id, sensor_type)
        if group_key not in packets:
            packets[group_key] = {"t": sensor_type, "n": node_id, "ts": ts}
            order.append(group_key)
        packets[group_key][key] = value

    return [packets[k] for k in order]


if __name__ == "__main__":
    # python3 db.py --indexes : build the missing INDEXES (deploy/install.sh
    # runs this with the services stopped)
    import sys
    import time
    if sys.argv[1:] != ["--indexes"]:
        sys.exit("usage: python3 db.py --indexes")
    if not DB_FILE.exists():
        print("   no sensors.db yet; nothing to index")
        sys.exit(0)
    conn = get_connection()
    conn.execute("PRAGMA busy_timeout = 30000")
    todo = missing_indexes(conn)
    if not todo:
        print("   sensors.db's indexes are already there")
    for name in todo:
        print(f"   building {name} (can take a few minutes on a big database)...", flush=True)
        began = time.monotonic()
        conn.execute(f"CREATE INDEX IF NOT EXISTS {name} ON readings ({INDEXES[name]})")
        conn.commit()
        print(f"   built {name} in {time.monotonic() - began:.0f} s")
    conn.close()