import os
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

# يقرأ الرابط من متغيرات البيئة (.env) ولو ما لقى يستخدم القيمة الافتراضية
DATABASE_URL = os.getenv(
    "POSTGRES_AUTH_URL",
    "postgresql+psycopg://admin:password123@postgres_db:5432/port_customs_db"
)

# إنشاء محرك الاتصال بـ PostgreSQL
# Providers give postgres:// or postgresql://; the installed driver is psycopg v3.
for _prefix in ("postgres://", "postgresql://"):
    if DATABASE_URL.startswith(_prefix):
        DATABASE_URL = "postgresql+psycopg://" + DATABASE_URL[len(_prefix):]
engine = create_engine(DATABASE_URL, pool_pre_ping=True)

# إنشاء مصنع الجلسات (كل طلب API بياخد جلسة للتعامل مع قاعدة البيانات)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# الكلاس الأساسي اللي كل الجداول (Models) هترث منه
Base = declarative_base()

# دالة تُستخدم مع Depends في FastAPI لفتح الجلسة وإغلاقها تلقائياً بعد كل طلب
def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()