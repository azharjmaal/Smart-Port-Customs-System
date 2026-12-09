import os
from pymongo import MongoClient

# رابط الاتصال بقاعدة بيانات MongoDB المحلية الخاصة بالتفتيش
MONGO_URI = os.getenv("MONGO_URL", "mongodb://admin:password123@mongo_db:27017/?authSource=admin")
client = MongoClient(MONGO_URI)

# إنشاء قاعدة بيانات مستقلة خاصة بالتفتيش
db = client["inspection_db"]

# تعريف المجموعة (Collection) الخاصة بالتفتيش
inspection_collection = db["inspections"]
outbox_collection = db["outbox_events"]