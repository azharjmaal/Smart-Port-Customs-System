import os
from typing import Iterable
from urllib.parse import quote

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jose import JWTError, jwt

SECRET_KEY = os.getenv("JWT_SECRET", "super-secret-port-key-2026")
ALGORITHM = "HS256"
bearer = HTTPBearer(auto_error=False)

SERVICES = {
    "cargo": os.getenv("MANIFEST_SERVICE_URL", "http://manifest_service:8000"),
    "inspections": os.getenv("INSPECTION_SERVICE_URL", "http://inspection_service:8001"),
    "customs": os.getenv("CUSTOMS_SERVICE_URL", "http://customs_service:8002"),
    "auth": os.getenv("AUTH_SERVICE_URL", "http://auth_service:8003"),
    "notifications": os.getenv("NOTIFICATION_SERVICE_URL", "http://notification_service:8004"),
    "reports": os.getenv("REPORTS_SERVICE_URL", "http://reports_service:8005"),
}

app = FastAPI(title="Port System API Gateway")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173", "http://127.0.0.1:5173",
        "http://localhost:5174", "http://127.0.0.1:5174",
        os.getenv("FRONTEND_ORIGIN", "https://smartport-frontend.onrender.com"),
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


async def current_user(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Missing or invalid Bearer token")
    try:
        return jwt.decode(credentials.credentials, SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")


def roles_allowed(*allowed: str):
    async def check(user: dict = Depends(current_user)):
        role = str(user.get("role", "")).lower()
        if role not in {r.lower() for r in allowed}:
            raise HTTPException(status_code=403, detail="Access forbidden for this role")
        return user
    return check


async def proxy(request: Request, base_url: str, target_path: str, user: dict | None = None):
    url = f"{base_url.rstrip('/')}/{target_path.lstrip('/')}" if target_path else base_url.rstrip("/") + "/"
    # Identity/internal headers are set by the gateway only; never trust the client's copies.
    headers = {k: v for k, v in request.headers.items() if k.lower() not in {"host", "content-length", "connection", "accept-encoding", "x-service-key"} and not k.lower().startswith("x-user-")}
    # Avoid upstream Brotli/Zstandard payloads being relayed with mismatched headers.
    headers["Accept-Encoding"] = "identity"
    if user:
        # HTTP header values must be ASCII. User names/departments may be Arabic,
        # so percent-encode them before forwarding to downstream services.
        # The original JWT remains available to services that need verified claims.
        headers["X-User-Name"] = quote(str(user.get("sub", "")), safe="")
        headers["X-User-Id"] = quote(str(user.get("user_id", "")), safe="")
        headers["X-User-Role"] = quote(str(user.get("role", "")), safe="")
        headers["X-User-Department"] = quote(str(user.get("department", "unspecified")), safe="")
    params = list(request.query_params.multi_items())
    body = await request.body()
    try:
        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            upstream = await client.request(request.method, url, headers=headers, params=params, content=body)
    except httpx.HTTPError as exc:
        # Return a normal response so CORS headers are still added and the UI shows the real reason.
        print(f"Upstream error {request.method} {url}: {exc!r}")
        raise HTTPException(status_code=502, detail="الخدمة غير متاحة حالياً، حاولي مرة أخرى بعد قليل")
    response_headers = {
        k: v for k, v in upstream.headers.items()
        if k.lower() not in {"content-length", "transfer-encoding", "connection", "content-encoding"}
    }
    return Response(content=upstream.content, status_code=upstream.status_code, headers=response_headers)


async def verify_customs_shipment_scope(request: Request, user: dict, shipment_number: str | None = None):
    if str(user.get("role", "")).lower() != "customsofficer":
        return
    candidate = shipment_number
    if not candidate and request.method in {"POST", "PATCH", "PUT"}:
        try:
            payload = await request.json()
            if isinstance(payload, dict):
                candidate = next((str(payload.get(k)).strip() for k in ("shipment_number", "shipment_id", "cargo_id", "shipment_ref") if payload.get(k)), None)
        except Exception:
            candidate = None
    if not candidate:
        return
    headers = {
        "X-User-Id": quote(str(user.get("user_id", "")), safe=""),
        "X-User-Role": quote(str(user.get("role", "")), safe=""),
    }
    async with httpx.AsyncClient(timeout=8.0) as client:
        response = await client.get(f"{SERVICES['cargo']}/shipments/{quote(candidate, safe='')}", headers=headers)
    if response.status_code != 200:
        raise HTTPException(status_code=403, detail="لا يمكنك الوصول إلى هذه الشحنة أو تنفيذ إجراء عليها لأنها غير مسندة إلى حسابك")


@app.get("/")
async def root():
    return {"message": "Port System API Gateway is running", "services": list(SERVICES)}


# Authentication endpoints: login/register are public; user administration is admin-only.
@app.api_route("/auth/login", methods=["POST"])
@app.api_route("/auth/register", methods=["POST"])
async def public_auth(request: Request):
    # Public sign-up creates an active CustomsOfficer, so it is off unless explicitly enabled.
    if request.url.path == "/auth/register" and os.getenv("ALLOW_PUBLIC_REGISTRATION", "false").lower() != "true":
        raise HTTPException(status_code=403, detail="التسجيل العام مغلق؛ مدير النظام هو من ينشئ الحسابات")
    return await proxy(request, SERVICES["auth"], f"auth/{request.url.path.removeprefix('/auth/')}")

@app.api_route("/auth/users", methods=["GET", "POST"], dependencies=[Depends(roles_allowed("Admin"))])
async def auth_users(request: Request):
    return await proxy(request, SERVICES["auth"], "auth/users")

@app.api_route("/auth/users/{path:path}", methods=["PATCH", "DELETE"], dependencies=[Depends(roles_allowed("Admin"))])
async def auth_user_item(request: Request, path: str):
    return await proxy(request, SERVICES["auth"], f"auth/users/{path}")

@app.api_route("/auth/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], dependencies=[Depends(current_user)])
async def auth_other(request: Request, path: str):
    return await proxy(request, SERVICES["auth"], f"auth/{path}")


@app.get("/search/{search_key}", dependencies=[Depends(current_user)])
async def unified_manifest_search(search_key: str, user: dict = Depends(current_user)):
    """Search all operational services using manifest_id or final release number."""
    async with httpx.AsyncClient(timeout=12.0) as client:
        async def get_json(url, fallback, headers=None):
            try:
                response = await client.get(url, headers=headers)
                if response.status_code >= 400:
                    return fallback
                return response.json()
            except Exception:
                return fallback
        cargo_rows = await get_json(f"{SERVICES['cargo']}/cargo/", [])
        cargo = next((x for x in cargo_rows if str(x.get("tracking_number")) == search_key), None)
        shipment_rows = await get_json(f"{SERVICES['cargo']}/shipments/", [])
        matched_release = next((x for x in shipment_rows if str(x.get("final_release_number")) == search_key), None)
        if cargo is None and matched_release:
            cargo = next((x for x in cargo_rows if str(x.get("tracking_number")) == str(matched_release.get("manifest_id"))), None)
        if cargo is None:
            cargo = await get_json(f"{SERVICES['cargo']}/cargo/by-release/{search_key}", None)
        manifest_id = str((cargo or {}).get("tracking_number") or search_key)
        shipment_releases = [x for x in shipment_rows if str(x.get("manifest_id")) == manifest_id]
        inspection_rows, assessment_rows, goods_permits, exit_permits, customs_record, reports, notifications = await __import__('asyncio').gather(
            get_json(f"{SERVICES['inspections']}/inspections/", []),
            get_json(f"{SERVICES['customs']}/customs/assessments", []),
            get_json(f"{SERVICES['customs']}/customs/permits", []),
            get_json(f"{SERVICES['customs']}/customs/exit-permits", []),
            get_json(f"{SERVICES['customs']}/customs/by-manifest/{manifest_id}", None),
            get_json(f"{SERVICES['reports']}/reports/by-manifest/{manifest_id}", []),
            get_json(f"{SERVICES['notifications']}/notifications/by-manifest/{manifest_id}", [], headers={"X-User-Name": quote(str(user.get("sub", "")), safe="")}),
        )
    return {
        "search_key": search_key,
        "manifest_id": manifest_id,
        "manifest": cargo,
        "shipment_releases": shipment_releases,
        "inspections": [x for x in inspection_rows if str(x.get("manifest_id") or x.get("cargo_id")) == manifest_id],
        "customs_record": customs_record,
        "assessments": [x for x in assessment_rows if str(x.get("manifest_id")) == manifest_id],
        "goods_permits": [x for x in goods_permits if str(x.get("manifest_id")) == manifest_id],
        "exit_permits": [x for x in exit_permits if str(x.get("manifest_id")) == manifest_id],
        "reports": reports,
        "notifications": notifications,
    }

# Port / manifest operations.
@app.api_route("/cargo", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Port", "CustomsOfficer", "Inspector"))])
@app.api_route("/cargo/", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Port", "CustomsOfficer", "Inspector"))])
async def cargo_root_get(request: Request):
    return await proxy(request, SERVICES["cargo"], "cargo/")

@app.api_route("/cargo", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Port"))])
@app.api_route("/cargo/", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Port"))])
async def cargo_root_post(request: Request):
    return await proxy(request, SERVICES["cargo"], "cargo/")

@app.api_route("/cargo/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], dependencies=[Depends(roles_allowed("Admin", "Port", "CustomsOfficer"))])
async def cargo_routes(request: Request, path: str, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["cargo"], f"cargo/{path}", user=user)


@app.api_route("/shipments", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Port", "CustomsOfficer", "Inspector"))])
@app.api_route("/shipments/", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Port", "CustomsOfficer", "Inspector"))])
async def shipment_root_get(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["cargo"], "shipments/", user=user)

@app.api_route("/shipments/{path:path}", methods=["GET", "POST", "PATCH", "DELETE"], dependencies=[Depends(roles_allowed("Admin", "Port"))])
async def shipment_routes(request: Request, path: str, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["cargo"], f"shipments/{path}", user=user)

# Read-only access to persisted inspection attachments for authorized archive viewers.
@app.api_route("/inspection-files/{filename}", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Inspector", "CustomsOfficer", "Port"))])
async def get_inspection_archive_file(request: Request, filename: str):
    return await proxy(request, SERVICES["inspections"], f"uploads/{filename}")


# Inspection operations.
@app.api_route("/inspections", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Inspector", "CustomsOfficer", "Port"))])
@app.api_route("/inspections/", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Inspector", "CustomsOfficer", "Port"))])
async def inspection_root_get(request: Request):
    # Customs staff may read completed inspection outcomes to select eligible shipments,
    # but only inspectors/admins can create or change inspection records.
    return await proxy(request, SERVICES["inspections"], "inspections/")

@app.api_route("/inspections", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Inspector"))])
@app.api_route("/inspections/", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Inspector"))])
async def inspection_root_post(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["inspections"], "inspections/", user=user)

@app.api_route("/inspections/{path:path}", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Inspector", "CustomsOfficer"))])
async def inspection_routes_get(request: Request, path: str):
    return await proxy(request, SERVICES["inspections"], f"inspections/{path}")

@app.api_route("/inspections/{path:path}", methods=["POST", "PUT", "PATCH", "DELETE"], dependencies=[Depends(roles_allowed("Admin", "Inspector"))])
async def inspection_routes_write(request: Request, path: str, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["inspections"], f"inspections/{path}", user=user)


# Port staff may read shipment-linked customs assessment totals to issue the combined final invoice.
@app.api_route("/customs/assessments", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer", "Port"))])
async def list_customs_assessments_for_invoice(request: Request):
    return await proxy(request, SERVICES["customs"], "customs/assessments")

# Customs operations are available to customs officers and administrators.
@app.api_route("/customs", methods=["GET", "POST", "PATCH"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer"))])
@app.api_route("/customs/", methods=["GET", "POST", "PATCH"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer"))])
async def customs_root(request: Request, user: dict = Depends(current_user)):
    await verify_customs_shipment_scope(request, user)
    return await proxy(request, SERVICES["customs"], "customs/", user=user)

@app.api_route("/customs/exit-permits", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer", "Port"))])
async def list_exit_permits(request: Request):
    return await proxy(request, SERVICES["customs"], "customs/exit-permits")

@app.api_route("/customs/exit-permits", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Port"))])
async def issue_shipment_exit_permit(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["customs"], "customs/exit-permits", user=user)

@app.api_route("/customs/shipments/{shipment_number}/final-release", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer"))])
async def customs_final_release(request: Request, shipment_number: str, user: dict = Depends(current_user)):
    await verify_customs_shipment_scope(request, user, shipment_number)
    return await proxy(request, SERVICES["customs"], f"customs/shipments/{shipment_number}/final-release", user=user)

@app.api_route("/customs-finance/{path:path}", methods=["GET", "POST"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer"))])
async def customs_finance_routes(request: Request, path: str, user: dict = Depends(current_user)):
    await verify_customs_shipment_scope(request, user)
    return await proxy(request, SERVICES["customs"], f"customs-finance/{path}", user=user)

@app.api_route("/customs/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], dependencies=[Depends(roles_allowed("Admin", "CustomsOfficer"))])
async def customs_routes(request: Request, path: str, user: dict = Depends(current_user)):
    await verify_customs_shipment_scope(request, user)
    return await proxy(request, SERVICES["customs"], f"customs/{path}", user=user)


# Finance operations are isolated to Accountant, with narrowly scoped actions for Port and Customs.
@app.api_route("/finance/charges", methods=["GET"], dependencies=[Depends(roles_allowed("Admin", "Accountant", "Port"))])
async def finance_charges_get(request: Request):
    return await proxy(request, SERVICES["customs"], "finance/charges")

@app.api_route("/finance/charges", methods=["POST"], dependencies=[Depends(roles_allowed("Admin", "Port"))])
async def finance_charges_post(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["customs"], "finance/charges", user=user)

@app.get("/finance-uploads/{path:path}", dependencies=[Depends(roles_allowed("Admin", "Accountant"))])
async def finance_uploads_get(request: Request, path: str):
    return await proxy(request, SERVICES["customs"], f"finance-uploads/{path}")

@app.api_route("/finance/{path:path}", methods=["GET", "POST", "PATCH"], dependencies=[Depends(roles_allowed("Admin", "Accountant", "Port"))])
async def finance_routes(request: Request, path: str, user: dict = Depends(current_user)):
    role = str(user.get("role", "")).lower()
    if request.method in {"POST", "PATCH"} and role not in {"admin", "accountant", "port"}:
        raise HTTPException(status_code=403, detail="Finance access forbidden")
    if path in {"payments", "deposits"} and request.method == "GET" and role not in {"admin", "accountant"}:
        raise HTTPException(status_code=403, detail="Only Accountant can view financial ledgers")
    if path == "invoices" and request.method == "GET" and role not in {"admin", "accountant", "port"}:
        raise HTTPException(status_code=403, detail="Invoices are available to Port and Accountant")
    if path.startswith("deposits/request") and role not in {"admin", "port"}:
        raise HTTPException(status_code=403, detail="Only Port can request a deposit")
    if path.startswith("deposits/") and path.endswith("/receive") and role not in {"admin", "accountant"}:
        raise HTTPException(status_code=403, detail="Only Accountant can receive deposits")
    if path.startswith("deposits/") and path.endswith("/settlement") and role not in {"admin", "accountant"}:
        raise HTTPException(status_code=403, detail="Only Accountant can settle deposits")
    if path == "invoices" and request.method == "POST" and role not in {"admin", "port"}:
        raise HTTPException(status_code=403, detail="Only Port can issue port invoices")
    if path == "payments" and request.method == "POST" and role not in {"admin", "accountant"}:
        raise HTTPException(status_code=403, detail="Only Accountant can record payments")
    if (path == "payments/attachment" or (path.startswith("payments/") and path.endswith("/verify"))) and role not in {"admin", "accountant"}:
        raise HTTPException(status_code=403, detail="Only Accountant can manage payment evidence")
    return await proxy(request, SERVICES["customs"], f"finance/{path}", user=user)

# Notifications and reports require an authenticated user; service-side role rules can be tightened later.
@app.api_route("/notifications", methods=["GET", "POST"], dependencies=[Depends(current_user)])
@app.api_route("/notifications/", methods=["GET", "POST"], dependencies=[Depends(current_user)])
async def notifications_root(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["notifications"], "notifications/", user=user)

@app.api_route("/notifications/{path:path}", methods=["GET", "POST", "PATCH", "DELETE"], dependencies=[Depends(current_user)])
async def notifications_routes(request: Request, path: str, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["notifications"], f"notifications/{path}", user=user)

@app.api_route("/reports", methods=["GET", "POST"], dependencies=[Depends(current_user)])
@app.api_route("/reports/", methods=["GET", "POST"], dependencies=[Depends(current_user)])
async def reports_root(request: Request, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["reports"], "reports/", user=user)

@app.api_route("/reports/{path:path}", methods=["GET", "POST", "PATCH", "DELETE"], dependencies=[Depends(current_user)])
async def reports_routes(request: Request, path: str, user: dict = Depends(current_user)):
    return await proxy(request, SERVICES["reports"], f"reports/{path}", user=user)
