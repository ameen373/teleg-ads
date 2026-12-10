let uploadMiddleware = (_req, _res, next) => next();

try {
  const multerMod = await import("multer");
  const multer = multerMod.default || multerMod;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }
  });
  const singleUpload = upload.single("media");
  uploadMiddleware = (req, res, next) => {
    singleUpload(req, res, (err) => {
      if (!err) return next();
      if (err?.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "حجم الملف يتجاوز الحد المسموح (25MB)" });
      }
      return res.status(400).json({ error: err?.message || "تعذر معالجة الملف المرفوع" });
    });
  };
} catch {
  uploadMiddleware = (_req, res) =>
    res.status(503).json({ error: "حزمة رفع الملفات غير مثبتة على الخادم" });
}

export { uploadMiddleware };
