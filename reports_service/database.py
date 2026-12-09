import os
from pymongo import MongoClient

MONGO_URI = os.getenv("MONGO_URL", "mongodb://admin:password123@mongo_db:27017/?authSource=admin")
client = MongoClient(MONGO_URI)

db = client["reports_db"]
reports_collection = db["reports"]