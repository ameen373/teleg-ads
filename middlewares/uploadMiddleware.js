let uploadMiddleware = (_req, _res, next) => next();

try {
  const multerMod = await import("multer");
  const multer = multerMod.default || multerMod;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }
  });
  uploadMiddleware = upload.single("media");
} catch {
  uploadMiddleware = (_req, res) =>
    res.status(503).json({ error: "حزمة رفع الملفات غير مثبتة على الخادم" });
}

export { uploadMiddleware };

// روابط الملف:
// يستورد من: multer (عبر import ديناميكي مع fallback آمن).
// يصدّر: uploadMiddleware.
// يرتبط بـ: routes/campaignRoutes.js لمعالجة رفع ملفات الوسائط في مسار /api/media/upload.
