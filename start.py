"""Run all services in one Render web service. Only the gateway is reachable from outside.

One Python process (the free plan has 512 MB; seven processes do not fit): every backend gets
its own uvicorn server and thread on 127.0.0.1, and the gateway listens on $PORT.
"""
import importlib.util
import os
import sys
import threading
import time

import uvicorn

BACKENDS = {  # folder: (port, environment variable holding its URL)
    "auth_service": (8003, "AUTH_SERVICE_URL"),
    "manifest_service": (8000, "MANIFEST_SERVICE_URL"),
    "inspection_service": (8001, "INSPECTION_SERVICE_URL"),
    "customs_service": (8002, "CUSTOMS_SERVICE_URL"),
    "notification_service": (8004, "NOTIFICATION_SERVICE_URL"),
    "reports_service": (8005, "REPORTS_SERVICE_URL"),
}
ROOT = os.path.dirname(os.path.abspath(__file__))


def load_app(folder):
    """Import <folder>/main.py. Services reuse module names (database, models...), so keep them apart."""
    path = os.path.join(ROOT, folder)
    local = [name[:-3] for name in os.listdir(path) if name.endswith(".py")]
    for name in local:
        sys.modules.pop(name, None)
    sys.path.insert(0, path)
    try:
        spec = importlib.util.spec_from_file_location(f"{folder}_main", os.path.join(path, "main.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module.app
    finally:
        sys.path.remove(path)
        for name in local:
            sys.modules.pop(name, None)


def main():
    missing = [k for k in ("DATABASE_URL", "MONGO_URL", "JWT_SECRET", "INTERNAL_SERVICE_TOKEN") if not os.getenv(k)]
    if missing:
        sys.exit("Missing environment variables: " + ", ".join(missing))

    for key in ("POSTGRES_AUTH_URL", "MANIFEST_DATABASE_URL", "CUSTOMS_DB_URL"):
        os.environ[key] = os.environ["DATABASE_URL"]
    for port, url_key in BACKENDS.values():
        os.environ[url_key] = f"http://127.0.0.1:{port}"

    for folder, (port, _) in BACKENDS.items():
        server = uvicorn.Server(uvicorn.Config(load_app(folder), host="127.0.0.1", port=port))
        thread = threading.Thread(target=server.run, name=folder, daemon=True)
        thread.start()
        deadline = time.time() + 120
        while not server.started:
            if not thread.is_alive() or time.time() > deadline:
                sys.exit(f"{folder} failed to start; see the error above.")
            time.sleep(0.1)

    uvicorn.run(load_app("api_gateway"), host="0.0.0.0", port=int(os.getenv("PORT", "10000")))


if __name__ == "__main__":
    main()
