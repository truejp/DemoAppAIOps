"""Aurora catalog service.

Python / Flask / PostgreSQL. Instana auto-instruments Flask, psycopg2 and
outgoing HTTP calls, so every request produces a trace with DB exit spans.

Demo levers:
  * CACHE_WARMUP_MB  - memory allocated at startup ("product image cache").
                       Lower the container memory limit below this and the pod
                       is OOMKilled on boot -> CrashLoopBackOff.
  * chaos settings   - latency (pg_sleep inside the DB) and a memory leak.
                       Persisted in PostgreSQL so they survive restarts, just
                       like a bad feature flag would.
"""
import os

if os.getenv("INSTANA_ENABLED", "true").lower() == "true":
    try:
        import instana  # noqa: F401  (auto-instrumentation, must load first)
    except Exception as exc:  # pragma: no cover
        print(f"Instana instrumentation not loaded: {exc}", flush=True)

import json
import logging
import random
import signal
import socket
import sys
import threading
import time

import psycopg2
from psycopg2 import pool
from psycopg2.extras import RealDictCursor
from flask import Flask, jsonify, request
from waitress import serve

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [catalog] %(message)s")
log = logging.getLogger("catalog")

VERSION = os.getenv("APP_VERSION", "1.0.0")
PORT = int(os.getenv("PORT", "8080"))
CACHE_WARMUP_MB = int(os.getenv("CACHE_WARMUP_MB", "96"))
LEAK_MB_PER_SEC = int(os.getenv("LEAK_MB_PER_SEC", "4"))
STARTED = time.time()

DB = dict(
    host=os.getenv("DB_HOST", "localhost"),
    port=int(os.getenv("DB_PORT", "5432")),
    dbname=os.getenv("DB_NAME", "aurora"),
    user=os.getenv("DB_USER", "aurora"),
    password=os.getenv("DB_PASSWORD", "aurora"),
    connect_timeout=3,
)

PRODUCTS = [
    # sku, name, origin, roast, notes, price_cents, emoji, hue
    ("ETH-YIR", "Yirgacheffe Sunrise", "Ethiopia", "Light", "Jasmine · bergamot · honey", 1890, "☀️", 38),
    ("COL-HUI", "Huila Night Shift", "Colombia", "Medium", "Dark chocolate · cherry · caramel", 1690, "🌙", 262),
    ("KEN-NYE", "Nyeri Peaberry", "Kenya", "Light", "Blackcurrant · grapefruit · tomato leaf", 2150, "🍒", 350),
    ("GUA-ANT", "Antigua Volcano", "Guatemala", "Medium", "Cocoa · spice · brown sugar", 1750, "🌋", 14),
    ("SUM-MAN", "Sumatra Mandheling", "Indonesia", "Dark", "Cedar · earth · dark cocoa", 1590, "🌿", 142),
    ("BRA-CER", "Cerrado Everyday", "Brazil", "Medium", "Hazelnut · milk chocolate", 1290, "🌰", 28),
    ("CRC-TAR", "Tarrazú Honey", "Costa Rica", "Light", "Apricot · orange blossom · honey", 1990, "🍯", 45),
    ("PAN-GEI", "Panama Geisha Reserve", "Panama", "Light", "Lavender · peach · jasmine", 4900, "💎", 190),
    ("RWA-KIV", "Lake Kivu Washed", "Rwanda", "Light", "Red apple · black tea · lemon", 1850, "🍎", 0),
    ("MEX-CHI", "Chiapas Decaf", "Mexico", "Medium", "Almond · toffee · soft citrus", 1490, "🌵", 95),
    ("YEM-MOC", "Mocha Heritage", "Yemen", "Medium", "Wine · dried fruit · cardamom", 3600, "🏺", 300),
    ("AUR-ESP", "Aurora Espresso Blend", "Blend", "Dark", "Molasses · cherry cola · cocoa nib", 1690, "✨", 280),
]

app = Flask(__name__)
db_pool = None
db_ready = threading.Event()

chaos = {"latency_ms": 0, "memory_leak": False}
_leak = []
_image_cache = None


# --------------------------------------------------------------------------- startup
def warm_cache():
    """Allocate and touch CACHE_WARMUP_MB of memory so it really counts as RSS."""
    global _image_cache
    if CACHE_WARMUP_MB <= 0:
        return
    log.info("Warming product image cache (%d MB) ...", CACHE_WARMUP_MB)
    size = CACHE_WARMUP_MB * 1024 * 1024
    buf = bytearray(size)
    buf[::4096] = b"\x01" * len(range(0, size, 4096))  # touch every page
    _image_cache = buf
    log.info("Image cache ready")


def init_db():
    global db_pool
    delay = 1
    while True:
        try:
            db_pool = pool.ThreadedConnectionPool(1, 12, **DB)
            with db() as cur:
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS products (
                      id SERIAL PRIMARY KEY, sku TEXT UNIQUE, name TEXT, origin TEXT, roast TEXT,
                      notes TEXT, price_cents INT, stock INT, emoji TEXT, hue INT);
                    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
                    """
                )
                cur.execute("SELECT count(*) AS n FROM products")
                if cur.fetchone()["n"] == 0:
                    for p in PRODUCTS:
                        cur.execute(
                            "INSERT INTO products (sku,name,origin,roast,notes,price_cents,emoji,hue,stock)"
                            " VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                            (*p, random.randint(40, 120)),
                        )
                    log.info("Seeded %d products", len(PRODUCTS))
            load_chaos()
            db_ready.set()
            log.info("Connected to PostgreSQL at %s", DB["host"])
            return
        except Exception as exc:
            log.warning("PostgreSQL not ready (%s), retrying in %ss", exc, delay)
            time.sleep(delay)
            delay = min(delay * 2, 10)


class db:
    """Context manager yielding a dict cursor from the pool, committing on exit."""

    def __enter__(self):
        self.conn = db_pool.getconn()
        self.cur = self.conn.cursor(cursor_factory=RealDictCursor)
        return self.cur

    def __exit__(self, exc_type, *_):
        try:
            if exc_type:
                self.conn.rollback()
            else:
                self.conn.commit()
        finally:
            self.cur.close()
            db_pool.putconn(self.conn)


def load_chaos():
    with db() as cur:
        cur.execute("SELECT value FROM settings WHERE key = 'chaos'")
        row = cur.fetchone()
    if row:
        chaos.update(json.loads(row["value"]))


def save_chaos():
    with db() as cur:
        cur.execute(
            "INSERT INTO settings (key, value) VALUES ('chaos', %s)"
            " ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
            (json.dumps(chaos),),
        )


def leak_worker():
    while True:
        time.sleep(1)
        if chaos["memory_leak"]:
            chunk = bytearray(LEAK_MB_PER_SEC * 1024 * 1024)
            chunk[::4096] = b"\x01" * len(range(0, len(chunk), 4096))
            _leak.append(chunk)
        elif _leak:
            _leak.clear()


def chaos_refresher():
    """Pick up chaos changes made by other replicas / the remediation playbook."""
    while True:
        time.sleep(5)
        if db_ready.is_set():
            try:
                load_chaos()
            except Exception as exc:
                log.warning("Could not refresh chaos settings: %s", exc)


def rss_bytes():
    try:
        with open("/proc/self/status") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        pass
    import resource

    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if sys.platform == "darwin" else peak * 1024


def inject_latency(cur):
    if chaos["latency_ms"] > 0:
        # Slow down inside the database so Instana blames the DB call.
        cur.execute("SELECT pg_sleep(%s)", (chaos["latency_ms"] / 1000.0,))


# --------------------------------------------------------------------------- routes
@app.get("/healthz")
def healthz():
    return jsonify(status="ok")


@app.get("/readyz")
def readyz():
    if not db_ready.is_set():
        return jsonify(status="starting"), 503
    try:
        with db() as cur:
            cur.execute("SELECT 1")
        return jsonify(status="ready")
    except Exception as exc:
        return jsonify(status="db-unavailable", error=str(exc)), 503


@app.get("/api/info")
def info():
    return jsonify(
        service="catalog",
        runtime="python",
        version=VERSION,
        pod=socket.gethostname(),
        uptime_s=round(time.time() - STARTED),
        ready=db_ready.is_set(),
        memory={"rss_bytes": rss_bytes(), "limit_bytes": int(os.getenv("MEMORY_LIMIT_BYTES", "0") or 0)},
        cache_mb=CACHE_WARMUP_MB,
        leaked_mb=len(_leak) * LEAK_MB_PER_SEC,
        chaos=chaos,
    )


@app.get("/api/products")
def list_products():
    search = request.args.get("search", "").strip()
    with db() as cur:
        inject_latency(cur)
        if search:
            like = f"%{search}%"
            cur.execute(
                "SELECT * FROM products WHERE name ILIKE %s OR origin ILIKE %s OR notes ILIKE %s ORDER BY id",
                (like, like, like),
            )
        else:
            cur.execute("SELECT * FROM products ORDER BY id")
        return jsonify(cur.fetchall())


@app.get("/api/products/<int:pid>")
def get_product(pid):
    with db() as cur:
        inject_latency(cur)
        cur.execute("SELECT * FROM products WHERE id = %s", (pid,))
        row = cur.fetchone()
    if not row:
        return jsonify(error="not found"), 404
    return jsonify(row)


@app.get("/api/recommendations")
def recommendations():
    with db() as cur:
        cur.execute("SELECT * FROM products WHERE stock > 0 ORDER BY random() LIMIT 3")
        return jsonify(cur.fetchall())


@app.post("/api/products/<int:pid>/reserve")
def reserve(pid):
    qty = int((request.get_json(silent=True) or {}).get("quantity", 1))
    with db() as cur:
        inject_latency(cur)
        cur.execute(
            "UPDATE products SET stock = stock - %s WHERE id = %s AND stock >= %s RETURNING id, stock",
            (qty, pid, qty),
        )
        row = cur.fetchone()
    if not row:
        return jsonify(error="insufficient stock", product_id=pid), 409
    return jsonify(row)


@app.post("/api/restock")
def restock():
    with db() as cur:
        cur.execute(
            "UPDATE products SET stock = stock + (30 + floor(random() * 50))::int"
            " WHERE stock < 25 RETURNING id, name, stock"
        )
        rows = cur.fetchall()
    if rows:
        log.info("Restocked %d products", len(rows))
    return jsonify(restocked=rows)


@app.get("/api/chaos")
def get_chaos():
    return jsonify(chaos)


@app.post("/api/chaos")
def set_chaos():
    body = request.get_json(silent=True) or {}
    if "latency_ms" in body:
        chaos["latency_ms"] = max(0, min(int(body["latency_ms"]), 10000))
    if "memory_leak" in body:
        chaos["memory_leak"] = bool(body["memory_leak"])
    save_chaos()
    log.warning("Chaos settings changed: %s", chaos)
    return jsonify(chaos)


if __name__ == "__main__":
    # As PID 1, Python ignores SIGTERM unless a handler is installed.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    warm_cache()
    threading.Thread(target=init_db, daemon=True).start()
    threading.Thread(target=leak_worker, daemon=True).start()
    threading.Thread(target=chaos_refresher, daemon=True).start()
    log.info("Catalog %s listening on :%d", VERSION, PORT)
    serve(app, host="0.0.0.0", port=PORT, threads=16, ident="aurora-catalog")
