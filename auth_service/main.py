from fastapi import FastAPI, HTTPException, status, Depends
from pydantic import BaseModel, EmailStr
from typing import List, Optional, Literal
from database import Base, engine, get_db # استيراد مجموعة MongoDB الخاصة بالمستخدمين
import os
import models
from datetime import datetime, timedelta, timezone
from jose import jwt, JWTError
from passlib.context import CryptContext
from sqlalchemy.orm import Session
from sqlalchemy import func
from models import User
from schemas import UserModel, RoleUpdateModel, AdminCreateUserModel, AdminUpdateUserModel
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from fastapi.middleware.cors import CORSMiddleware

Base.metadata.create_all(bind=engine)
with engine.begin() as conn:
    if engine.dialect.name == "postgresql":
        conn.execute(__import__("sqlalchemy").text("ALTER TABLE users ADD COLUMN IF NOT EXISTS department VARCHAR DEFAULT 'غير محدد'"))
        conn.execute(__import__("sqlalchemy").text("ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_image TEXT"))
app=FastAPI(title="Auth Service")
@app.on_event("startup")
def startup_event():
    create_first_admin()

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

SECRET_KEY = os.getenv("JWT_SECRET", "super-secret-port-key-2026")
ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_MINUTES = int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", "20"))
INTERNAL_SERVICE_TOKEN = os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

def hash_password(password: str) -> str:
    return pwd_context.hash(password)

def verify_password(plain_password: str, hashed_password: str) -> bool:
    return pwd_context.verify(plain_password, hashed_password)

def create_first_admin():
    username = os.getenv("FIRST_ADMIN_USERNAME")
    email = os.getenv("FIRST_ADMIN_EMAIL")
    password = os.getenv("FIRST_ADMIN_PASSWORD")

    if not username or not email or not password:
        print("FIRST_ADMIN_USERNAME/EMAIL/PASSWORD not fully configured; skipping bootstrap admin creation. Existing accounts remain available.")
        return

    db = next(get_db())

    try:
        admin = db.query(User).filter(
            (User.username == username) | (User.email == email)
        ).first()

        if admin:
            print("First admin already exists.")
            return

        new_admin = User(
            username=username,
            email=email,
            hashed_password=hash_password(password),
            role="Admin",
            department="إدارة النظام",
            is_active=True
        )

        db.add(new_admin)
        db.commit()

        print("First admin created successfully.")

    except Exception:
        db.rollback()
        raise

    finally:
        db.close()

security = HTTPBearer()

def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(security),
    db: Session = Depends(get_db),
) -> User:
    token = credentials.credentials
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        username: Optional[str] = payload.get("sub")
        if not username:
            raise credentials_exception
    except JWTError:
        raise credentials_exception

    user = db.query(User).filter(User.username == username).first()
    if not user:
        raise credentials_exception
    return user

def create_access_token(data: dict) -> str:
    to_encode = data.copy()
    expire = datetime.now(timezone.utc) + timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"exp": expire})
    return jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)

def require_admin(
    current_user: User = Depends(get_current_user),
) -> User:
    if not current_user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Inactive user",
        )
    if current_user.role != "Admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin privileges required",
        )
    return current_user

# نموذج البيانات (Pydantic Model) لتسجيل مستخدم جديد
class UserModel(BaseModel):
    username: str
    email: EmailStr
    password: str  # (ملاحظة: للتوضيح والمشروع حالياً، ويُفضل تشفيره لاحقاً)
    role: str = "Inspector"  # مثل: Admin, Inspector, CustomsOfficer
class LoginModel(BaseModel):
    username: str
    password: str
#تحديد البيانات المطلوبة لما نغيّر حالة حساب المستخدم (تفعيل أو تعطيل
class UserStatusUpdate(BaseModel):
    is_active: bool

class ProfileUpdateModel(BaseModel):
    username: str
    email: EmailStr
    profile_image: Optional[str] = None
    current_password: Optional[str] = None
    password: Optional[str] = None
@app.get("/")
def auth_root():
    return {"message": "Auth Service is running and connected to PostgresqlDB (auth_db)"}

# 1.تسجيل مستخدم جديد
@app.post("/auth/register", status_code=status.HTTP_201_CREATED)
def register_user(user_in: UserModel, db: Session = Depends(get_db)):
    # 1. التأكد من عدم تكرار اسم المستخدم في PostgreSQL
    existing_user = db.query(User).filter((User.username == user_in.username) | (User.email == user_in.email)
    ).first()
    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Username or email already exists",
        )

    # 2. تشفير كلمة المرور قبل الحفظ
    hashed_pw = hash_password(user_in.password)

    # 3. إنشاء سجل المستخدم وحفظه في جدول users
    new_user = User(
    username=user_in.username,
    email=user_in.email,
    hashed_password=hashed_pw,
    role="CustomsOfficer",  # دور افتراضي آمن ولا يُؤخذ من طلب التسجيل العام
    department=user_in.department,
    is_active=True,
    )

    db.add(new_user)
    db.commit()
    db.refresh(new_user)


    # 4. تجهيز البيانات المرجعة بدون كلمة المرور
    user_data = {
        "id": new_user.id,
        "username": new_user.username,
        "email": new_user.email,
        "role": new_user.role,
    }

    return {
        "message": "User registered successfully",
        "data": user_data,
    }

# 2.حذف مستخدم 

@app.delete("/auth/users/{user_id}")
def delete_user(
    user_id: int,
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    user = db.query(User).filter(User.id == user_id).first()

    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found",
        )

    if user.username == os.getenv("FIRST_ADMIN_USERNAME"):
        raise HTTPException(status_code=403, detail="The primary administrator account is protected")

    if user.id == admin_user.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You cannot delete your own account",
        )

    if user.role == "Admin":
        admin_count = db.query(User).filter(User.role == "Admin").count()
        if admin_count <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot delete the last remaining Admin",
            )

    db.delete(user)
    db.commit()

    return {"message": "User deleted successfully", "user_id": user_id}
# 3. تسجيل الدخول
@app.post("/auth/refresh")
def refresh_access_token(current_user: User = Depends(get_current_user)):
    if not current_user.is_active:
        raise HTTPException(status_code=403, detail="Inactive user")
    token = create_access_token({"sub": current_user.username, "user_id": str(current_user.id), "role": current_user.role or "user", "department": current_user.department or "غير محدد"})
    return {"access_token": token, "token_type": "bearer", "username": current_user.username, "role": current_user.role}

@app.post("/auth/login")
def login_user(user: LoginModel, db: Session = Depends(get_db)):
    # 1. البحث عن المستخدم
    normalized_username = user.username.strip().lower()
    db_user = db.query(User).filter(func.lower(User.username) == normalized_username).first()

    # 2. التحقق من بيانات الدخول
    if not db_user or not verify_password(user.password, db_user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials",
        )

    # 3. التحقق من حالة الحساب
    if not db_user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Your account is inactive",
        )

    # 4. إنشاء التوكن
    access_token = create_access_token(
        data={
            "sub": db_user.username,
            "user_id": str(db_user.id),
            "role": db_user.role or "user",
            "department": db_user.department or "غير محدد",
        }
    )

    return {
        "message": "Login successful",
        "access_token": access_token,
        "token_type": "bearer",
        "username": db_user.username,
        "role": db_user.role
    }

    
    # 3. إنشاء التوكن باستخدام خصائص كائن User
    access_token = create_access_token(
        data={
            "sub": db_user.username,
            "user_id": str(db_user.id),
            "role": db_user.role or "user",
            "department": db_user.department or "غير محدد",
        }
    )

    return {
        "message": "Login successful",
        "access_token": access_token,
        "token_type": "bearer",
        "username": db_user.username,
        "role": db_user.role
    }
# 4. استعراض جميع المستخدمين المسجلين في النظام

@app.get("/auth/profile")
def get_profile(current_user: User = Depends(get_current_user)):
    return {"id": current_user.id, "username": current_user.username, "email": current_user.email,
            "role": current_user.role, **({"department": current_user.department} if current_user.role == "Admin" else {}),
            "profile_image": current_user.profile_image, "is_active": current_user.is_active,
            "is_primary_admin": current_user.username.strip().lower() == (os.getenv("FIRST_ADMIN_USERNAME") or "").strip().lower()}

@app.patch("/auth/profile")
def update_profile(profile: ProfileUpdateModel, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    username = profile.username.strip().lower()
    email = str(profile.email).strip().lower()
    primary_admin_name = (os.getenv("FIRST_ADMIN_USERNAME") or "").strip().lower()
    if current_user.username.strip().lower() == primary_admin_name and (username != current_user.username.strip().lower() or email != current_user.email.strip().lower()):
        raise HTTPException(status_code=403, detail="Primary administrator identity details are protected")
    duplicate = db.query(User).filter(User.id != current_user.id, ((User.username == username) | (User.email == email))).first()
    if duplicate:
        raise HTTPException(status_code=400, detail="Username or email already exists")
    if profile.password:
        if not profile.current_password:
            raise HTTPException(status_code=400, detail="Current password is required to change the password")
        if not verify_password(profile.current_password, current_user.hashed_password):
            raise HTTPException(status_code=400, detail="Current password is incorrect")
        if len(profile.password) < 8:
            raise HTTPException(status_code=400, detail="Password must be at least 8 characters")
    if profile.profile_image and len(profile.profile_image) > 5_000_000:
        raise HTTPException(status_code=413, detail="Profile image is too large")
    current_user.username = username
    current_user.email = email
    if "profile_image" in getattr(profile, "model_fields_set", getattr(profile, "__fields_set__", set())):
        current_user.profile_image = profile.profile_image
    if profile.password:
        current_user.hashed_password = hash_password(profile.password)
    db.commit(); db.refresh(current_user)
    return {"message": "Profile updated", "data": {"id": current_user.id, "username": current_user.username,
            "email": current_user.email, "role": current_user.role, **({"department": current_user.department} if current_user.role == "Admin" else {}),
            "profile_image": current_user.profile_image}, "access_token": create_access_token({"sub": current_user.username, "user_id": str(current_user.id), "role": current_user.role, "department": current_user.department or "غير محدد"})}


@app.get("/auth/internal/customs-brokers/{user_id}")
def get_internal_customs_broker(user_id: int, x_service_key: str | None = __import__("fastapi").Header(default=None), db: Session = Depends(get_db)):
    if x_service_key != INTERNAL_SERVICE_TOKEN:
        raise HTTPException(status_code=403, detail="Internal service authorization required")
    user = db.query(User).filter(User.id == user_id, User.is_active == True, User.role == "CustomsOfficer").first()
    if not user:
        raise HTTPException(status_code=404, detail="Active CustomsOfficer account not found")
    return {"id": user.id, "username": user.username, "role": user.role, "department": user.department}


@app.get("/auth/directory")
def get_user_directory(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    users = db.query(User).filter(User.is_active == True).order_by(User.username.asc()).all()
    return [{"id": u.id, "username": u.username, "email": u.email, "role": u.role, "department": getattr(u, "department", "غير محدد"), "is_active": u.is_active} for u in users]

@app.get("/auth/users", response_model=List[dict])
def get_all_users(
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    users = db.query(User).all()

    return [
        {
            "id": u.id,
            "username": u.username,
            "email": u.email,
            "role": u.role,
            "department": getattr(u, "department", "غير محدد"),
            "is_primary_admin": bool(os.getenv("FIRST_ADMIN_USERNAME") and u.username == os.getenv("FIRST_ADMIN_USERNAME")),
            "is_active": u.is_active,
        }
        for u in users
    ]

# انشاء مستخدم بواسطة الادمن 
@app.post("/auth/users", status_code=status.HTTP_201_CREATED)
def create_user_by_admin(
    user_in: AdminCreateUserModel,
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    if user_in.role == "Admin" and admin_user.username.strip().lower() != (os.getenv("FIRST_ADMIN_USERNAME") or "").strip().lower():
        raise HTTPException(status_code=403, detail="Only the primary administrator can create another administrator")

    existing_user = db.query(User).filter(
        (User.username == user_in.username) |
        (User.email == user_in.email)
    ).first()

    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Username or email already exists",
        )

    new_user = User(
        username=user_in.username,
        email=user_in.email,
        hashed_password=hash_password(user_in.password),
        role=user_in.role,
        department=user_in.department,
        is_active=True,
    )

    db.add(new_user)
    db.commit()
    db.refresh(new_user)

    return {
        "message": "User created successfully",
        "data": {
            "id": new_user.id,
            "username": new_user.username,
            "email": new_user.email,
            "role": new_user.role,
            "department": new_user.department,
            "is_active": new_user.is_active,
        },
    }
# تعديل جميع بيانات المستخدم بواسطة مدير النظام
@app.patch("/auth/users/{user_id}")
def update_user_details(
    user_id: int,
    user_in: AdminUpdateUserModel,
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    target_user = db.query(User).filter(User.id == user_id).first()
    if not target_user:
        raise HTTPException(status_code=404, detail="User not found")

    if target_user.username == os.getenv("FIRST_ADMIN_USERNAME"):
        raise HTTPException(status_code=403, detail="The primary administrator account is protected")

    username = user_in.username.strip().lower()
    email = str(user_in.email).strip().lower()
    duplicate = db.query(User).filter(
        User.id != user_id,
        ((User.username == username) | (User.email == email))
    ).first()
    if duplicate:
        raise HTTPException(status_code=400, detail="Username or email already exists")

    if target_user.id == admin_user.id and username != target_user.username:
        raise HTTPException(status_code=400, detail="You cannot change your own username")

    if target_user.role == "Admin" and user_in.role != "Admin":
        admin_count = db.query(User).filter(User.role == "Admin").count()
        if admin_count <= 1:
            raise HTTPException(status_code=400, detail="Cannot demote the last remaining Admin")
    if target_user.id == admin_user.id and not user_in.is_active:
        raise HTTPException(status_code=400, detail="You cannot deactivate your own account")
    if target_user.role == "Admin" and not user_in.is_active:
        active_admins = db.query(User).filter(User.role == "Admin", User.is_active == True).count()
        if active_admins <= 1:
            raise HTTPException(status_code=400, detail="Cannot deactivate the last active Admin")

    target_user.username = username
    target_user.email = email
    target_user.role = user_in.role
    target_user.is_active = user_in.is_active
    db.commit()
    db.refresh(target_user)
    return {"message": "User updated successfully", "data": {
        "id": target_user.id, "username": target_user.username, "email": target_user.email,
        "role": target_user.role, "is_active": target_user.is_active
    }}


# ترقية الادوار عن طريق الادمن
@app.patch("/auth/users/{user_id}/role")
def update_user_role(
    user_id: int,
    role_in: RoleUpdateModel,
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    target_user = db.query(User).filter(User.id == user_id).first()
    if not target_user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found",
        )

    if target_user.username == os.getenv("FIRST_ADMIN_USERNAME"):
        raise HTTPException(status_code=403, detail="The primary administrator account is protected")

    # منع تنزيل آخر حساب Admin في النظام
    if target_user.role == "Admin" and role_in.role != "Admin":
        admin_count = db.query(User).filter(User.role == "Admin").count()
        if admin_count <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot demote the last remaining Admin",
            )

    target_user.role = role_in.role
    db.commit()
    db.refresh(target_user)

    return {
        "message": "User role updated successfully",
        "data": {
            "id": target_user.id,
            "username": target_user.username,
            "email": target_user.email,
            "role": target_user.role,
        },
    }
@app.patch("/auth/users/{user_id}/status")
def update_user_status(
    user_id: int,
    status_in: UserStatusUpdate,
    db: Session = Depends(get_db),
    admin_user: User = Depends(require_admin),
):
    target_user = db.query(User).filter(User.id == user_id).first()

    if not target_user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found",
        )

    if target_user.username == os.getenv("FIRST_ADMIN_USERNAME"):
        raise HTTPException(status_code=403, detail="The primary administrator account is protected")

    # منع تعطيل حساب الأدمن الذي سجل الدخول
    if target_user.id == admin_user.id and not status_in.is_active:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You cannot deactivate your own account",
        )

    # منع تعطيل آخر حساب أدمن نشط
    if target_user.role == "Admin" and not status_in.is_active:
        active_admins = db.query(User).filter(
            User.role == "Admin",
            User.is_active == True
        ).count()

        if active_admins <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot deactivate the last active Admin",
            )

    target_user.is_active = status_in.is_active
    db.commit()
    db.refresh(target_user)

    return {
        "message": "User status updated successfully",
        "data": {
            "id": target_user.id,
            "username": target_user.username,
            "is_active": target_user.is_active,
        },
    }