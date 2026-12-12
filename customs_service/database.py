import os
from pymongo import MongoClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

MONGO_URI = os.getenv("MONGO_URL", "mongodb://admin:password123@mongo_db:27017/?authSource=admin")
client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
db = client[os.getenv("CUSTOMS_MONGO_DB", "customs_db")]
customs_collection = db["customs"]
tariffs_collection = db["tariffs"]
assessments_collection = db["assessments"]
permits_collection = db["permits"]
finance_invoices_collection = db["finance_invoices"]
finance_payments_collection = db["finance_payments"]
deposits_collection = db["deposits"]
port_charges_collection = db["port_charges"]
customs_invoices_collection = db["customs_invoices"]
customs_payments_collection = db["customs_payments"]


def remove_legacy_default_tariffs():
    """Remove only the five hard-coded placeholder tariffs from earlier builds."""
    placeholders = [
        {"item_description": "General Cargo", "duty_rate": 0.05, "fixed_fee": 50.0},
        {"item_description": "Electronics", "duty_rate": 0.05, "fixed_fee": 50.0},
        {"item_description": "Vehicles", "duty_rate": 0.15, "fixed_fee": 100.0},
        {"item_description": "Food", "duty_rate": 0.02, "fixed_fee": 25.0},
        {"item_description": "Medical", "duty_rate": 0.0, "fixed_fee": 0.0},
    ]
    for item in placeholders:
        tariffs_collection.delete_one(item)

def calculate_customs_charges(item_description: str, declared_value: float):
    declared = float(declared_value or 0.0)
    if declared <= 0:
        return 0.0, 0.0
    tariff = tariffs_collection.find_one({"item_description": item_description}) if item_description else None
    if not tariff:
        raise ValueError("No customs tariff is configured for this goods description")
    rate = float(tariff.get("duty_rate", 0.0))
    fee = float(tariff.get("fixed_fee", 0.0))
    return round(declared * rate, 2), round(fee, 2)

DATABASE_URL = os.getenv("CUSTOMS_DB_URL", os.getenv("POSTGRES_AUTH_URL", "postgresql+psycopg://admin:password123@postgres_db:5432/port_customs_db"))
# Providers give postgres:// or postgresql://; the installed driver is psycopg v3.
for _prefix in ("postgres://", "postgresql://"):
    if DATABASE_URL.startswith(_prefix):
        DATABASE_URL = "postgresql+psycopg://" + DATABASE_URL[len(_prefix):]
engine = create_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

def get_db():
    db_session = SessionLocal()
    try:
        yield db_session
    finally:
        db_session.close()
