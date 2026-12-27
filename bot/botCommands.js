// bot/botCommands.js - TG Ads Telegram bot webhook, commands, and channel lifecycle handlers
import { CONFIG, createChannelSchema, mapChannelRow } from "../models.js";
import {
  BOT_TOKEN,
  BOT_USERNAME,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  TG_RATE_LIMIT_CONFIG,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { telegramApi } from "./telegramBot.js";
import {
  sendSystemNotification,
  notifyChannelApprovedReferral,
  notifyChannelTitleChanged,
  notifyChannelSubscriberDrop,
  notifyChannelAdminAccessLost,
  notifyChannelArchiveBlocked,
  NOTIFICATION_TYPES
} from "./botNotifications.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText,
  buildReferralLink,
  normalizeReferralCode
} from "../services/referralService.js";
import { ensureUserDoc } from "../services/walletService.js";
import {
  invalidateChannelSnapshotCache,
  publishPlatformFreePromo,
  resolveTelegramChatPhotoUrl
} from "../services/channelService.js";
import { triggerPassiveMonitoringIfDue } from "../jobs/releaseEarningsJob.js";

const VERIFIED_OR_REGISTERED_STATUSES = new Set([
  "approved",
  "pending_admin",
  "pending_review"
]);

const SUBSCRIBER_DROP_ALERT_RATIO = 0.65; // Alert when subscribers drop by more than 35%

const SUPPORTED_COMMAND_LANGS = Object.freeze([
  "ar", "en", "zh", "hi", "es", "fr", "bn", "pt", "id", "ur",
  "ru", "de", "ja", "pcm", "mr", "vi", "te", "sw", "tr"
]);
const SUPPORTED_COMMAND_LANG_SET = new Set(SUPPORTED_COMMAND_LANGS);

const BOT_TEXT = Object.freeze({
  channels_empty: {
    ar: "لا توجد قنوات نشطة مسجلة لحسابك في TG Ads حالياً.",
    en: "No active channels are registered under your TG Ads account yet.",
    zh: "您的 TG Ads 账户下尚无已注册的活跃频道。",
    hi: "आपके TG Ads खाते के अंतर्गत अभी कोई सक्रिय चैनल पंजीकृत नहीं है।",
    es: "Aún no hay canales activos registrados en tu cuenta de TG Ads.",
    fr: "Aucune chaîne active n'est encore enregistrée sous votre compte TG Ads.",
    bn: "আপনার TG Ads অ্যাকাউন্টে এখনো কোনো সক্রিয় চ্যানেল নিবন্ধিত নেই।",
    pt: "Ainda não há canais ativos registrados na sua conta do TG Ads.",
    id: "Belum ada kanal aktif yang terdaftar di akun TG Ads Anda.",
    ur: "آپ کے TG Ads اکاؤنٹ کے تحت ابھی کوئی فعال چینل رجسٹرڈ نہیں ہے۔",
    ru: "На вашем аккаунте TG Ads пока нет зарегистрированных активных каналов.",
    de: "Für Ihr TG-Ads-Konto sind noch keine aktiven Kanäle registriert.",
    ja: "TG Ads アカウントに登録されているアクティブなチャンネルはまだありません。",
    pcm: "No active channel dey under your TG Ads account now.",
    mr: "तुमच्या TG Ads खात्याखाली अद्याप कोणतेही सक्रिय चॅनेल नोंदणीकृत नाही.",
    vi: "Hiện chưa có kênh hoạt động nào được đăng ký trên tài khoản TG Ads của bạn.",
    te: "మీ TG Ads ఖాతా కింద ఇంకా చురుకైన ఛానెల్‌లు నమోదు కాలేదు.",
    sw: "Hakuna chaneli zinazofanya kazi zilizosajiliwa kwenye akaunti yako ya TG Ads bado.",
    tr: "TG Ads hesabınızda henüz kayıtlı aktif kanal bulunmuyor."
  },
  channels_header: {
    ar: "📺 <b>قنواتك في TG Ads</b>",
    en: "📺 <b>Your TG Ads Channels</b>",
    zh: "📺 <b>您在 TG Ads 的频道</b>",
    hi: "📺 <b>TG Ads में आपके चैनल</b>",
    es: "📺 <b>Tus canales en TG Ads</b>",
    fr: "📺 <b>Vos chaînes TG Ads</b>",
    bn: "📺 <b>TG Ads-এ আপনার চ্যানেলসমূহ</b>",
    pt: "📺 <b>Seus canais no TG Ads</b>",
    id: "📺 <b>Kanal TG Ads Anda</b>",
    ur: "📺 <b>TG Ads میں آپ کے چینلز</b>",
    ru: "📺 <b>Ваши каналы в TG Ads</b>",
    de: "📺 <b>Ihre TG-Ads-Kanäle</b>",
    ja: "📺 <b>TG Ads のチャンネル</b>",
    pcm: "📺 <b>Your TG Ads Channels</b>",
    mr: "📺 <b>TG Ads मधील तुमची चॅनेल्स</b>",
    vi: "📺 <b>Kênh TG Ads của bạn</b>",
    te: "📺 <b>TG Ads లో మీ ఛానెల్‌లు</b>",
    sw: "📺 <b>Chaneli Zako za TG Ads</b>",
    tr: "📺 <b>TG Ads Kanallarınız</b>"
  },
  admin_badge_yes: {
    ar: "أدمن ✅", en: "Admin ✅", zh: "管理员 ✅", hi: "एडमिन ✅", es: "Admin ✅",
    fr: "Admin ✅", bn: "অ্যাডমিন ✅", pt: "Admin ✅", id: "Admin ✅", ur: "ایڈمن ✅",
    ru: "Админ ✅", de: "Admin ✅", ja: "管理者 ✅", pcm: "Admin ✅", mr: "अ‍ॅडमिन ✅",
    vi: "Quản trị ✅", te: "అడ్మిన్ ✅", sw: "Admin ✅", tr: "Yönetici ✅"
  },
  admin_badge_no: {
    ar: "بدون صلاحية ⚠️", en: "No Admin ⚠️", zh: "无权限 ⚠️", hi: "बिना अनुमति ⚠️", es: "Sin admin ⚠️",
    fr: "Sans droits ⚠️", bn: "অনুমতি নেই ⚠️", pt: "Sem admin ⚠️", id: "Tanpa admin ⚠️", ur: "بغیر اجازت ⚠️",
    ru: "Нет прав ⚠️", de: "Kein Admin ⚠️", ja: "権限なし ⚠️", pcm: "No Admin ⚠️", mr: "अनुमती नाही ⚠️",
    vi: "Thiếu quyền ⚠️", te: "అడ్మిన్ లేదు ⚠️", sw: "Hakuna Admin ⚠️", tr: "Yetkisiz ⚠️"
  },
  subscribers_unit: {
    ar: "مشترك", en: "subscribers", zh: "订阅者", hi: "सब्सक्राइबर", es: "suscriptores",
    fr: "abonnés", bn: "সাবস্ক্রাইবার", pt: "inscritos", id: "pelanggan", ur: "سبسکرائبرز",
    ru: "подписчиков", de: "Abonnenten", ja: "登録者", pcm: "subscribers", mr: "सबस्क्रायबर्स",
    vi: "người đăng ký", te: "సబ్‌స్క్రైబర్లు", sw: "wanachama", tr: "abone"
  },
  private_channel_title: {
    ar: "تم رفض القناة الخاصة في TG Ads",
    en: "Private Channel Rejected in TG Ads",
    zh: "TG Ads 已拒绝私有频道",
    hi: "TG Ads में निजी चैनल अस्वीकृत",
    es: "Canal privado rechazado en TG Ads",
    fr: "Chaîne privée refusée sur TG Ads",
    bn: "TG Ads-এ প্রাইভেট চ্যানেল বাতিল হয়েছে",
    pt: "Canal privado rejeitado no TG Ads",
    id: "Kanal Privat Ditolak di TG Ads",
    ur: "TG Ads میں نجی چینل مسترد کر دیا گیا",
    ru: "Приватный канал отклонён в TG Ads",
    de: "Privater Kanal in TG Ads abgelehnt",
    ja: "TG Ads で非公開チャンネルが拒否されました",
    pcm: "We No Fit Accept Private Channel for TG Ads",
    mr: "TG Ads मध्ये खाजगी चॅनेल नाकारले",
    vi: "Kênh riêng tư bị từ chối trên TG Ads",
    te: "TG Ads లో ప్రైవేట్ ఛానెల్ తిరస్కరించబడింది",
    sw: "Chaneli ya Kibinafsi Imekataliwa kwenye TG Ads",
    tr: "Gizli Kanal TG Ads'te Reddedildi"
  },
  private_channel_body: {
    ar: (botUsername) =>
      `يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username) في منصة TG Ads (@${botUsername}). يرجى جعل القناة عامة ثم إعادة المحاولة.`,
    en: (botUsername) =>
      `Only public channels with a public @username are accepted in TG Ads (@${botUsername}). Please make the channel public and try again.`,
    zh: (botUsername) =>
      `TG Ads (@${botUsername}) 仅接受拥有公开用户名（@username）的公开频道。请将频道设为公开后重试。`,
    hi: (botUsername) =>
      `TG Ads (@${botUsername}) में केवल सार्वजनिक @username वाले चैनल स्वीकार किए जाते हैं। कृपया चैनल को सार्वजनिक करें और पुनः प्रयास करें।`,
    es: (botUsername) =>
      `En TG Ads (@${botUsername}) solo se aceptan canales públicos con @username. Haz el canal público e inténtalo de nuevo.`,
    fr: (botUsername) =>
      `Seules les chaînes publiques avec un @username sont acceptées sur TG Ads (@${botUsername}). Rendez la chaîne publique puis réessayez.`,
    bn: (botUsername) =>
      `TG Ads (@${botUsername})-এ শুধুমাত্র পাবলিক @username যুক্ত চ্যানেল গ্রহণ করা হয়। চ্যানেল পাবলিক করে আবার চেষ্টা করুন।`,
    pt: (botUsername) =>
      `No TG Ads (@${botUsername}) só são aceitos canais públicos com @username. Torne o canal público e tente novamente.`,
    id: (botUsername) =>
      `Hanya kanal publik dengan @username yang diterima di TG Ads (@${botUsername}). Jadikan kanal publik lalu coba lagi.`,
    ur: (botUsername) =>
      `TG Ads (@${botUsername}) میں صرف عوامی @username والے چینلز قبول کیے جاتے ہیں۔ براہ کرم چینل کو عوامی بنا کر دوبارہ کوشش کریں۔`,
    ru: (botUsername) =>
      `В TG Ads (@${botUsername}) принимаются только публичные каналы с @username. Сделайте канал публичным и повторите попытку.`,
    de: (botUsername) =>
      `Bei TG Ads (@${botUsername}) werden nur öffentliche Kanäle mit @username akzeptiert. Machen Sie den Kanal öffentlich und versuchen Sie es erneut.`,
    ja: (botUsername) =>
      `TG Ads (@${botUsername}) では公開 @username を持つチャンネルのみ対象です。チャンネルを公開に変更して再試行してください。`,
    pcm: (botUsername) =>
      `Na only public channel wey get @username dey work for TG Ads (@${botUsername}). Make am public first then try again.`,
    mr: (botUsername) =>
      `TG Ads (@${botUsername}) मध्ये केवळ सार्वजनिक @username असलेली चॅनेल्स स्वीकारली जातात. चॅनेल सार्वजनिक करा आणि पुन्हा प्रयत्न करा.`,
    vi: (botUsername) =>
      `TG Ads (@${botUsername}) chỉ chấp nhận kênh công khai có @username. Hãy chuyển kênh sang công khai và thử lại.`,
    te: (botUsername) =>
      `TG Ads (@${botUsername}) లో పబ్లిక్ @username ఉన్న ఛానెల్‌లను మాత్రమే అనుమతిస్తారు. ఛానెల్‌ను పబ్లిక్ చేసి మళ్లీ ప్రయత్నించండి.`,
    sw: (botUsername) =>
      `Chaneli za umma zilizo na @username pekee ndizo zinakubalika kwenye TG Ads (@${botUsername}). Fanya chaneli iwe ya umma kisha ujaribu tena.`,
    tr: (botUsername) =>
      `TG Ads (@${botUsername}) yalnızca herkese açık @username sahibi kanalları kabul eder. Kanalı herkese açık yapıp tekrar deneyin.`
  },
  already_verified_title: {
    ar: "القناة مسجلة ومُتحقق منها مسبقاً في TG Ads",
    en: "Channel Already Verified in TG Ads",
    zh: "频道已在 TG Ads 验证",
    hi: "चैनल पहले से TG Ads में सत्यापित है",
    es: "Canal ya verificado en TG Ads",
    fr: "Chaîne déjà vérifiée sur TG Ads",
    bn: "চ্যানেলটি ইতিমধ্যে TG Ads-এ যাচাইকৃত",
    pt: "Canal já verificado no TG Ads",
    id: "Kanal Sudah Terverifikasi di TG Ads",
    ur: "چینل پہلے ہی TG Ads میں تصدیق شدہ ہے",
    ru: "Канал уже подтверждён в TG Ads",
    de: "Kanal bereits in TG Ads verifiziert",
    ja: "チャンネルはすでに TG Ads で認証済みです",
    pcm: "We Don Already Verify This Channel for TG Ads",
    mr: "चॅनेल आधीच TG Ads मध्ये सत्यापित आहे",
    vi: "Kênh đã được xác minh trên TG Ads",
    te: "ఛానెల్ ఇప్పటికే TG Ads లో ధృవీకరించబడింది",
    sw: "Chaneli Tayari Imethibitishwa kwenye TG Ads",
    tr: "Kanal Zaten TG Ads'te Doğrulandı"
  },
  already_verified_body: {
    ar: (title) =>
      `القناة "${title}" مسجلة ومُتحقق منها مسبقاً والبوت ما زال مسؤولاً فيها. لا يمكن إعادة تسجيلها أو تفعيلها مرة أخرى إلا بعد إزالة البوت من القناة أولاً.`,
    en: (title) =>
      `Channel "${title}" is already registered and verified in TG Ads, and the bot is still an admin. Re-registration requires removing the bot first.`,
    zh: (title) =>
      `频道“${title}”已在 TG Ads 注册并验证，且机器人仍是管理员。如需重新注册，请先移除机器人。`,
    hi: (title) =>
      `चैनल "${title}" पहले से TG Ads में पंजीकृत और सत्यापित है, और बॉट अभी भी एडमिन है। पुनः पंजीकरण के लिए पहले बॉट हटाएं।`,
    es: (title) =>
      `El canal "${title}" ya está registrado y verificado en TG Ads, y el bot sigue siendo admin. Para volver a registrarlo, retira primero el bot.`,
    fr: (title) =>
      `La chaîne « ${title} » est déjà enregistrée et vérifiée sur TG Ads, et le bot est toujours admin. Retirez d'abord le bot pour réenregistrer.`,
    bn: (title) =>
      `"${title}" চ্যানেলটি ইতিমধ্যে TG Ads-এ নিবন্ধিত ও যাচাইকৃত এবং বট এখনো অ্যাডমিন। পুনরায় নিবন্ধনের আগে বট সরান।`,
    pt: (title) =>
      `O canal "${title}" já está registrado e verificado no TG Ads, e o bot ainda é admin. Remova o bot primeiro para registrar novamente.`,
    id: (title) =>
      `Kanal "${title}" sudah terdaftar dan terverifikasi di TG Ads, dan bot masih admin. Hapus bot dulu untuk mendaftar ulang.`,
    ur: (title) =>
      `چینل "${title}" پہلے ہی TG Ads میں رجسٹرڈ اور تصدیق شدہ ہے، اور بوٹ ابھی بھی ایڈمن ہے۔ دوبارہ رجسٹریشن کے لیے پہلے بوٹ ہٹائیں۔`,
    ru: (title) =>
      `Канал «${title}» уже зарегистрирован и подтверждён в TG Ads, бот остаётся администратором. Для повторной регистрации сначала удалите бота.`,
    de: (title) =>
      `Der Kanal „${title}“ ist bereits in TG Ads registriert und verifiziert, und der Bot ist noch Admin. Entfernen Sie den Bot zuerst für eine Neuregistrierung.`,
    ja: (title) =>
      `チャンネル「${title}」は TG Ads に登録・認証済みで、ボットは引き続き管理者です。再登録には先にボットを削除してください。`,
    pcm: (title) =>
      `We don register and verify "${title}" for TG Ads already, and bot still dey admin. Remove bot first before you register am again.`,
    mr: (title) =>
      `"${title}" चॅनेल आधीच TG Ads मध्ये नोंदणीकृत व सत्यापित आहे आणि बॉट अद्याप अ‍ॅडमिन आहे. पुन्हा नोंदणीसाठी आधी बॉट काढा.`,
    vi: (title) =>
      `Kênh "${title}" đã được đăng ký và xác minh trên TG Ads, bot vẫn là quản trị viên. Hãy gỡ bot trước khi đăng ký lại.`,
    te: (title) =>
      `"${title}" ఛానెల్ ఇప్పటికే TG Ads లో నమోదు మరియు ధృవీకరించబడింది, బాట్ ఇంకా అడ్మిన్‌గానే ఉంది. మళ్లీ నమోదు చేయడానికి ముందు బాట్‌ను తొలగించండి.`,
    sw: (title) =>
      `Chaneli "${title}" tayari imesajiliwa na kuthibitishwa kwenye TG Ads, na boti bado ni admin. Ondoa boti kwanza ili kusajili tena.`,
    tr: (title) =>
      `"${title}" kanalı zaten TG Ads'te kayıtlı ve doğrulanmış, bot hâlâ yönetici. Yeniden kayıt için önce botu kaldırın.`
  },
  channel_detected_title: {
    ar: "تم التعرف على إضافتك لبوت TG Ads",
    en: "TG Ads Bot Addition Detected",
    zh: "已检测到添加 TG Ads 机器人",
    hi: "TG Ads बॉट जुड़ने का पता चला",
    es: "Se detectó la adición del bot de TG Ads",
    fr: "Ajout du bot TG Ads détecté",
    bn: "TG Ads বট যুক্ত হওয়ার তথ্য মিলেছে",
    pt: "Adição do bot TG Ads detectada",
    id: "Penambahan Bot TG Ads Terdeteksi",
    ur: "TG Ads بوٹ کے اضافے کی شناخت ہو گئی",
    ru: "Обнаружено добавление бота TG Ads",
    de: "Hinzufügen des TG-Ads-Bots erkannt",
    ja: "TG Ads ボットの追加を検出しました",
    pcm: "We See Say You Add TG Ads Bot",
    mr: "TG Ads बॉट जोडल्याचे आढळले",
    vi: "Đã phát hiện thêm bot TG Ads",
    te: "TG Ads బాట్ చేరిక గుర్తించబడింది",
    sw: "Kuongezwa kwa Boti ya TG Ads Kumegunduliwa",
    tr: "TG Ads Bot Eklemesi Algılandı"
  },
  channel_detected_body: {
    ar: (botUsername, title) =>
      `تم رصد إضافتك للبوت @${botUsername} كمسؤول في القناة "${title}". افتح قسم "قنواتي" في TG Ads لإكمال تحديد السعر (1$ - 3$) واللغة والتصنيف.`,
    en: (botUsername, title) =>
      `Detected @${botUsername} as an admin in "${title}". Open "My Channels" in TG Ads to set the CPM ($1-$3), language, and category.`,
    zh: (botUsername, title) =>
      `已在“${title}”中检测到 @${botUsername} 为管理员。请打开 TG Ads 的“我的频道”设置 CPM（$1-$3）、语言和类别。`,
    hi: (botUsername, title) =>
      `"${title}" में @${botUsername} को एडमिन के रूप में पहचाना गया। CPM ($1-$3), भाषा और श्रेणी सेट करने के लिए TG Ads में "My Channels" खोलें।`,
    es: (botUsername, title) =>
      `Se detectó a @${botUsername} como admin en "${title}". Abre "Mis canales" en TG Ads para configurar CPM ($1-$3), idioma y categoría.`,
    fr: (botUsername, title) =>
      `Bot @${botUsername} détecté comme admin dans « ${title} ». Ouvrez « Mes chaînes » dans TG Ads pour définir CPM ($1-$3), langue et catégorie.`,
    bn: (botUsername, title) =>
      `"${title}"-এ @${botUsername} অ্যাডমিন হিসেবে শনাক্ত হয়েছে। CPM ($1-$3), ভাষা ও ক্যাটাগরি সেট করতে TG Ads-এ "My Channels" খুলুন।`,
    pt: (botUsername, title) =>
      `Detectado @${botUsername} como admin em "${title}". Abra "Meus canais" no TG Ads para definir CPM ($1-$3), idioma e categoria.`,
    id: (botUsername, title) =>
      `Terdeteksi @${botUsername} sebagai admin di "${title}". Buka "Kanal Saya" di TG Ads untuk mengatur CPM ($1-$3), bahasa, dan kategori.`,
    ur: (botUsername, title) =>
      `"${title}" میں @${botUsername} بطور ایڈمن شناخت ہوا۔ CPM ($1-$3)، زبان اور کیٹیگری سیٹ کرنے کے لیے TG Ads میں "My Channels" کھولیں۔`,
    ru: (botUsername, title) =>
      `Бот @${botUsername} обнаружен как администратор в «${title}». Откройте «Мои каналы» в TG Ads, чтобы задать CPM ($1-$3), язык и категорию.`,
    de: (botUsername, title) =>
      `@${botUsername} wurde als Admin in „${title}“ erkannt. Öffnen Sie „Meine Kanäle“ in TG Ads für CPM ($1-$3), Sprache und Kategorie.`,
    ja: (botUsername, title) =>
      `「${title}」で @${botUsername} が管理者として検出されました。TG Ads の「マイチャンネル」から CPM（$1-$3）、言語、カテゴリを設定してください。`,
    pcm: (botUsername, title) =>
      `We see @${botUsername} as admin for "${title}". Open "My Channels" for TG Ads set CPM ($1-$3), language, and category.`,
    mr: (botUsername, title) =>
      `"${title}" मध्ये @${botUsername} अ‍ॅडमिन म्हणून आढळला. CPM ($1-$3), भाषा व श्रेणी सेट करण्यासाठी TG Ads मध्ये "My Channels" उघडा.`,
    vi: (botUsername, title) =>
      `Đã phát hiện @${botUsername} là quản trị viên tại "${title}". Mở "Kênh của tôi" trên TG Ads để đặt CPM ($1-$3), ngôn ngữ và danh mục.`,
    te: (botUsername, title) =>
      `"${title}" లో @${botUsername} అడ్మిన్‌గా గుర్తించబడింది. CPM ($1-$3), భాష మరియు వర్గం సెట్ చేయడానికి TG Ads లో "My Channels" తెరవండి.`,
    sw: (botUsername, title) =>
      `Imegunduliwa @${botUsername} kama admin katika "${title}". Fungua "Chaneli Zangu" kwenye TG Ads kuweka CPM ($1-$3), lugha na kategoria.`,
    tr: (botUsername, title) =>
      `"${title}" kanalında @${botUsername} yönetici olarak algılandı. CPM ($1-$3), dil ve kategori ayarlamak için TG Ads'te "Kanallarım"ı açın.`
  },
  inline_title: {
    ar: "مشاركة دعوة TG Ads",
    en: "Share TG Ads Invite",
    zh: "分享 TG Ads 邀请",
    hi: "TG Ads आमंत्रण साझा करें",
    es: "Compartir invitación de TG Ads",
    fr: "Partager l'invitation TG Ads",
    bn: "TG Ads আমন্ত্রণ শেয়ার করুন",
    pt: "Compartilhar convite do TG Ads",
    id: "Bagikan Undangan TG Ads",
    ur: "TG Ads دعوت شیئر کریں",
    ru: "Поделиться приглашением TG Ads",
    de: "TG-Ads-Einladung teilen",
    ja: "TG Ads 招待を共有",
    pcm: "Share TG Ads Invite",
    mr: "TG Ads आमंत्रण शेअर करा",
    vi: "Chia sẻ lời mời TG Ads",
    te: "TG Ads ఆహ్వానాన్ని పంచుకోండి",
    sw: "Shiriki Mwaliko wa TG Ads",
    tr: "TG Ads Davetini Paylaş"
  },
  inline_description: {
    ar: "إرسال دعوة منسّقة مع زر Open",
    en: "Send formatted invite with Open button",
    zh: "发送带 Open 按钮的格式化邀请",
    hi: "Open बटन के साथ फ़ॉर्मेटेड निमंत्रण भेजें",
    es: "Enviar invitación formateada con botón Open",
    fr: "Envoyer une invitation formatée avec le bouton Open",
    bn: "Open বাটনসহ ফরম্যাট করা আমন্ত্রণ পাঠান",
    pt: "Enviar convite formatado com botão Open",
    id: "Kirim undangan terformat dengan tombol Open",
    ur: "Open بٹن کے ساتھ فارمیٹ شدہ دعوت بھیجیں",
    ru: "Отправить приглашение с кнопкой Open",
    de: "Formatierte Einladung mit Open-Button senden",
    ja: "Open ボタン付きの招待を送信",
    pcm: "Send formatted invite with Open button",
    mr: "Open बटणासह फॉर्मेट केलेले आमंत्रण पाठवा",
    vi: "Gửi lời mời định dạng kèm nút Open",
    te: "Open బటన్‌తో ఫార్మాట్ చేసిన ఆహ్వానం పంపండి",
    sw: "Tuma mwaliko uliopangwa na kitufe cha Open",
    tr: "Open düğmeli biçimlendirilmiş davet gönder"
  },
  referral_title: {
    ar: "إحالة جديدة عبر رابطك في TG Ads",
    en: "New Referral via Your TG Ads Link",
    zh: "通过您的 TG Ads 链接获得新推荐",
    hi: "आपके TG Ads लिंक से नया रेफ़रल",
    es: "Nuevo referido mediante tu enlace de TG Ads",
    fr: "Nouveau parrainage via votre lien TG Ads",
    bn: "আপনার TG Ads লিংক দিয়ে নতুন রেফারেল",
    pt: "Nova indicação pelo seu link do TG Ads",
    id: "Referral Baru melalui Tautan TG Ads Anda",
    ur: "آپ کے TG Ads لنک سے نیا ریفرل",
    ru: "Новый реферал по вашей ссылке TG Ads",
    de: "Neue Empfehlung über Ihren TG-Ads-Link",
    ja: "TG Ads リンクから新規紹介がありました",
    pcm: "New Referral Enter Through Your TG Ads Link",
    mr: "तुमच्या TG Ads लिंकद्वारे नवीन रेफरल",
    vi: "Giới thiệu mới qua liên kết TG Ads của bạn",
    te: "మీ TG Ads లింక్ ద్వారా కొత్త రిఫరల్",
    sw: "Mrejeleo Mpya Kupitia Kiungo Chako cha TG Ads",
    tr: "Referans Bağlantınızla Yeni Referans"
  },
  referral_body: {
    ar: "انضم مستخدم جديد إلى منصة TG Ads عبر رابط الإحالة الخاص بك وستصلك عمولة 10% من أرباحه كناشر عند تحقيق المشاهدات.",
    en: "A new user joined TG Ads through your referral link. You will earn a 10% publisher commission as views are delivered.",
    zh: "有新用户通过您的推荐链接加入了 TG Ads，随着浏览量送达，您将获得 10% 的发布商佣金。",
    hi: "आपके रेफ़रल लिंक से एक नया उपयोगकर्ता TG Ads में जुड़ा है। व्यूज़ पूरे होने पर आपको 10% प्रकाशक कमीशन मिलेगा।",
    es: "Un nuevo usuario se unió a TG Ads mediante tu enlace de referido. Ganarás un 10% de comisión de editor al entregarse vistas.",
    fr: "Un nouvel utilisateur a rejoint TG Ads via votre lien de parrainage. Vous gagnerez 10% de commission éditeur sur les vues.",
    bn: "আপনার রেফারেল লিংক দিয়ে একজন নতুন ব্যবহারকারী TG Ads-এ যুক্ত হয়েছেন। ভিউ সম্পন্ন হলে আপনি ১০% প্রকাশক কমিশন পাবেন।",
    pt: "Um novo usuário entrou no TG Ads pelo seu link de indicação. Você ganhará 10% de comissão de editor conforme as entregas.",
    id: "Pengguna baru bergabung ke TG Ads melalui tautan referral Anda. Anda akan mendapat komisi penerbit 10% saat tayangan masuk.",
    ur: "آپ کے ریفرل لنک کے ذریعے ایک نیا صارف TG Ads میں شامل ہوا ہے۔ ویوز مکمل ہونے پر آپ کو 10% پبلشر کمیشن ملے گا۔",
    ru: "Новый пользователь присоединился к TG Ads по вашей реферальной ссылке. Вы будете получать 10% комиссии издателя за показы.",
    de: "Ein neuer Nutzer ist über Ihren Empfehlungslink TG Ads beigetreten. Sie erhalten 10% Publisher-Provision bei Auslieferung.",
    ja: "紹介リンク経由で新規ユーザーが TG Ads に参加しました。配信に応じて 10% のパブリッシャー報酬が発生します。",
    pcm: "New user join TG Ads through your referral link. You go get 10% publisher commission as views dey enter.",
    mr: "तुमच्या रेफरल लिंकद्वारे नवीन वापरकर्ता TG Ads मध्ये सामील झाला आहे. व्ह्यूज पूर्ण झाल्यावर तुम्हाला 10% कमिशन मिळेल.",
    vi: "Một người dùng mới đã tham gia TG Ads qua liên kết giới thiệu của bạn. Bạn sẽ nhận 10% hoa hồng khi lượt xem được ghi nhận.",
    te: "మీ రిఫరల్ లింక్ ద్వారా కొత్త వినియోగదారు TG Ads లో చేరారు. వీక్షణలు పూర్తయినప్పుడు మీకు 10% కమీషన్ లభిస్తుంది.",
    sw: "Mtumiaji mpya amejiunga na TG Ads kupitia kiungo chako cha rufaa. Utapata kamisheni ya 10% kadri maoni yanavyowasilishwa.",
    tr: "Referans bağlantınızla TG Ads'e yeni bir kullanıcı katıldı. Gösterimler ulaştıkça %10 yayıncı komisyonu kazanacaksınız."
  }
});

function pickText(bucketKey, lang, ...args) {
  const bucket = BOT_TEXT[bucketKey] || {};
  const entry = bucket[lang] ?? bucket.en ?? bucket.ar;
  return typeof entry === "function" ? entry(...args) : entry;
}

const CHAT_META_CACHE_TTL_MS = Math.max(
  15000,
  Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000)
);
const CHAT_META_CACHE_MAX = 1500;
const chatMetaCache = new Map();
const inFlightChatMemberUpdates = new Map();

function resolveCommandLanguage(userId, fallbackLang = "en") {
  const clean = String(fallbackLang || "").trim().toLowerCase().split("-")[0];
  if (clean && SUPPORTED_COMMAND_LANG_SET.has(clean)) return clean;
  return userId ? "en" : "en";
}

function getCachedChatMeta(channelId) {
  const now = Date.now();
  const entry = chatMetaCache.get(channelId);
  if (!entry || entry.expiresAt <= now) {
    if (entry) chatMetaCache.delete(channelId);
    return null;
  }
  return entry.value;
}

function setCachedChatMeta(channelId, value) {
  const now = Date.now();
  for (const [k, v] of chatMetaCache.entries()) {
    if (v.expiresAt <= now) chatMetaCache.delete(k);
  }
  chatMetaCache.set(channelId, {
    value,
    expiresAt: now + CHAT_META_CACHE_TTL_MS
  });
  while (chatMetaCache.size > CHAT_META_CACHE_MAX) {
    const oldestKey = chatMetaCache.keys().next().value;
    if (!oldestKey) break;
    chatMetaCache.delete(oldestKey);
  }
}

async function sendChannelsSummaryCommand(chatId, userId, lang = "en") {
  const userRes = await query(
    `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
    [String(userId)]
  );
  const resolvedLang = resolveCommandLanguage(
    userId,
    userRes.rows?.[0]?.language_code || lang
  );

  const res = await query(
    `SELECT id, title, username, subscribers, subscribers_delta_24h, status, is_bot_admin, bot_has_admin
     FROM ${Tables.CHANNELS}
     WHERE owner_id = $1 AND deleted_at IS NULL
     ORDER BY COALESCE(updated_at, 0) DESC
     LIMIT 10`,
    [String(userId)]
  );

  if (!res.rows || res.rows.length === 0) {
    await telegramApi("sendMessage", {
      chat_id: chatId,
      text: pickText("channels_empty", resolvedLang),
      parse_mode: "HTML"
    });
    return;
  }

  const unitLabel = pickText("subscribers_unit", resolvedLang);
  const lines = res.rows.map((r, idx) => {
    const isAdmin = Boolean(r.is_bot_admin ?? r.bot_has_admin);
    const delta = Number(r.subscribers_delta_24h || 0);
    const deltaText = delta > 0 ? `+${delta}` : String(delta);
    const adminBadge = pickText(isAdmin ? "admin_badge_yes" : "admin_badge_no", resolvedLang);
    return `${idx + 1}. <b>${r.title || r.username || r.id}</b> — ${Number(r.subscribers || 0)} ${unitLabel} (${deltaText}/24h) | ${adminBadge}`;
  });

  await telegramApi("sendMessage", {
    chat_id: chatId,
    text: `${pickText("channels_header", resolvedLang)}\n\n${lines.join("\n")}`,
    parse_mode: "HTML"
  });
}

async function processBotMyChatMemberUpdate(update) {
  try {
    if (!BOT_TOKEN || !update || !update.chat) return;

    const chat = update.chat;
    const actor = update.from;
    const newStatus = update.new_chat_member?.status;

    if (chat.type !== "channel") return;

    const cleanChatId = sanitizeEnvId(chat.id);
    const systemChannelIds = new Set(
      [MEDIA_STORAGE_CHAT_ID, VIEWS_CHECK_CHAT_ID]
        .map((id) => sanitizeEnvId(id))
        .filter(Boolean)
    );
    const isSystemChannel = Boolean(cleanChatId && systemChannelIds.has(cleanChatId));

    const channelDocId = String(chat.id);
    const existingRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 OR chat_id = $1 LIMIT 1`,
      [channelDocId]
    );
    const prev = existingRes.rows[0] ? mapChannelRow(existingRes.rows[0]) : null;
    const wasArchived = Boolean(
      prev?.deletedAt || prev?.deleted_at || prev?.status === "archived"
    );

    const isAdminNow = newStatus === "administrator" || newStatus === "creator";
    const canPostMessages =
      newStatus === "creator" || Boolean(update.new_chat_member?.can_post_messages);
    const hasAdmin = isAdminNow && canPostMessages;

    if (wasArchived && hasAdmin) {
      invalidateChannelSnapshotCache(prev?.id || channelDocId, {
        clearTelegramCooldown: true
      });
    }

    if (!chat.username) {
      if (isSystemChannel) return;
      if (isAdminNow && actor?.id) {
        const lang = resolveCommandLanguage(actor.id, actor.language_code);
        await sendSystemNotification(
          String(actor.id),
          pickText("private_channel_title", lang),
          pickText("private_channel_body", lang, BOT_USERNAME),
          NOTIFICATION_TYPES.WARNING
        );
        await telegramApi("leaveChat", { chat_id: chat.id }).catch(() => {});
      }
      return;
    }

    if (prev) {
      const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
      const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
      const prevStatus = String(prev.status || "").trim();
      const prevStillHasAdmin = Boolean(prev.isBotAdmin ?? prev.botHasAdmin ?? prev.botIsAdmin);
      const isAlreadyVerified = VERIFIED_OR_REGISTERED_STATUSES.has(prevStatus);

      if (isAlreadyVerified && prevStillHasAdmin && hasAdmin) {
        const notifyTargetId = actorOwnerId || existingOwnerId;
        if (notifyTargetId) {
          const lang = resolveCommandLanguage(notifyTargetId, actor?.language_code);
          await sendSystemNotification(
            notifyTargetId,
            pickText("already_verified_title", lang),
            pickText("already_verified_body", lang, prev.title || chat.title),
            NOTIFICATION_TYPES.WARNING
          );
        }
        return;
      }
    }

    let chatInfo = chat;
    let subscribersCount = prev ? Number(prev.subscribers || 0) : 0;
    const cachedMeta = getCachedChatMeta(channelDocId);

    if (cachedMeta) {
      chatInfo = cachedMeta.chatInfo || chat;
      subscribersCount = Number.isFinite(cachedMeta.subscribersCount)
        ? cachedMeta.subscribersCount
        : subscribersCount;
    } else {
      try {
        const [fetchedChat, fetchedCount] = await Promise.all([
          telegramApi("getChat", { chat_id: chat.id }),
          telegramApi("getChatMemberCount", { chat_id: chat.id })
        ]);
        chatInfo = fetchedChat || chat;
        const numericCount = Number(fetchedCount);
        if (Number.isFinite(numericCount)) {
          subscribersCount = numericCount;
        }
        setCachedChatMeta(channelDocId, {
          chatInfo,
          subscribersCount
        });
      } catch {}
    }

    const photoUrl = prev?.photoUrl
      ? prev.photoUrl
      : await resolveTelegramChatPhotoUrl(chatInfo, "");

    if (!prev) {
      if (!isAdminNow) return;

      const ownerId = actor?.id ? String(actor.id).trim() : "";
      if (ownerId) {
        await ensureUserDoc(ownerId, {
          telegram_user_id: ownerId,
          telegramId: ownerId,
          username: actor.username || "",
          firstName: actor.first_name || "",
          lastName: actor.last_name || "",
          languageCode: actor.language_code || "en"
        });
      }

      const newChannel = createChannelSchema({
        id: channelDocId,
        chatId: channelDocId,
        username: chat.username,
        title: chatInfo.title || chat.title,
        photoUrl,
        subscribers: subscribersCount,
        ownerId,
        ownerTelegramId: ownerId,
        cpmPrice: CONFIG.MIN_CPM_PRICE,
        language: "en",
        category: "other",
        botHasAdmin: hasAdmin,
        status: "awaiting_setup"
      });

      await query(
        `INSERT INTO ${Tables.CHANNELS} (
          id, chat_id, username, title, photo_url, subscribers,
          subscribers_prev_24h, subscribers_delta_24h, is_bot_admin, sync_status,
          owner_id, cpm_price, language, category, status, onboarding_step,
          bot_has_admin, permissions_verified, discovered_via_event,
          promo_post_sent, promo_message_id, total_views_delivered, total_earned,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16,
          $17, $18, TRUE,
          FALSE, NULL, 0, 0,
          $19, $20
        )
        ON CONFLICT (id) DO UPDATE SET
          username = EXCLUDED.username,
          title = EXCLUDED.title,
          photo_url = EXCLUDED.photo_url,
          subscribers = EXCLUDED.subscribers,
          owner_id = COALESCE(NULLIF(${Tables.CHANNELS}.owner_id, ''), EXCLUDED.owner_id),
          bot_has_admin = EXCLUDED.bot_has_admin,
          is_bot_admin = EXCLUDED.is_bot_admin,
          permissions_verified = EXCLUDED.permissions_verified,
          updated_at = EXCLUDED.updated_at`,
        [
          channelDocId,
          channelDocId,
          newChannel.username,
          newChannel.title,
          newChannel.photoUrl,
          newChannel.subscribers,
          newChannel.subscribersPrev24h,
          newChannel.subscribersDelta24h,
          newChannel.isBotAdmin,
          newChannel.syncStatus,
          newChannel.ownerId,
          newChannel.cpmPrice,
          newChannel.language,
          newChannel.category,
          newChannel.status,
          newChannel.onboardingStep,
          newChannel.botHasAdmin,
          newChannel.permissionsVerified,
          newChannel.createdAt,
          newChannel.updatedAt
        ]
      );

      if (ownerId) {
        const lang = resolveCommandLanguage(ownerId, actor?.language_code);
        await sendSystemNotification(
          ownerId,
          pickText("channel_detected_title", lang),
          pickText("channel_detected_body", lang, BOT_USERNAME, newChannel.title),
          "channel_detected"
        );
      }
      return;
    }

    const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
    const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
    const ownerId = existingOwnerId || actorOwnerId;
    const nowTs = Date.now();
    const reactivatingArchived = Boolean(wasArchived && hasAdmin);

    let nextStatus = prev.status;
    if (!hasAdmin) {
      if (prev.status !== "awaiting_setup" && prev.status !== "discovered" && prev.status !== "archived") {
        nextStatus = "permission_lost";
      }
    } else if (
      prev.status === "permission_lost" ||
      prev.status === "bot_removed" ||
      wasArchived
    ) {
      nextStatus =
        subscribersCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    }

    const nextTitle = chatInfo.title || prev.title;
    const nextPhotoUrl = photoUrl || prev.photoUrl || "";
    const prevSubscribers = Number(prev.subscribers || 0);
    const delta24h = subscribersCount - Number(prev.subscribersPrev24h ?? prevSubscribers);

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET owner_id = $2,
           title = $3,
           username = $4,
           photo_url = $5,
           subscribers = $6,
           subscribers_delta_24h = $7,
           bot_has_admin = $8,
           is_bot_admin = $8,
           permissions_verified = $8,
           sync_status = $9,
           status = $10,
           updated_at = $11,
           deleted_at = CASE WHEN $12 THEN NULL ELSE deleted_at END,
           rejection_reason = CASE WHEN $12 THEN NULL ELSE rejection_reason END
       WHERE id = $1`,
      [
        prev.id,
        ownerId,
        nextTitle,
        chat.username,
        nextPhotoUrl,
        subscribersCount,
        delta24h,
        hasAdmin,
        hasAdmin ? "ok" : "bot_removed",
        nextStatus,
        nowTs,
        reactivatingArchived
      ]
    );

    if (
      ownerId &&
      prev.title &&
      nextTitle &&
      prev.title.trim() !== nextTitle.trim()
    ) {
      await notifyChannelTitleChanged(ownerId, {
        oldTitle: prev.title,
        newTitle: nextTitle,
        username: chat.username
      });
    }

    if (
      ownerId &&
      prevSubscribers >= 100 &&
      subscribersCount <= prevSubscribers * SUBSCRIBER_DROP_ALERT_RATIO
    ) {
      await notifyChannelSubscriberDrop(ownerId, {
        title: nextTitle,
        username: chat.username,
        previousSubscribers: prevSubscribers,
        currentSubscribers: subscribersCount,
        delta: subscribersCount - prevSubscribers
      });
    }

    if (!hasAdmin) {
      const wasAlreadyLost =
        prev.status === "permission_lost" || prev.status === "bot_removed";
      if (
        ownerId &&
        !wasAlreadyLost &&
        prev.status !== "awaiting_setup" &&
        prev.status !== "discovered" &&
        prev.status !== "archived"
      ) {
        await notifyChannelAdminAccessLost(ownerId, {
          title: nextTitle,
          username: chat.username
        });
      }
    } else if (
      (prev.status === "permission_lost" || prev.status === "bot_removed") &&
      nextStatus === "approved" &&
      !prev.promoPostSent
    ) {
      const approvedChannel = {
        ...prev,
        ownerId,
        title: nextTitle,
        username: chat.username,
        photoUrl: nextPhotoUrl,
        subscribers: subscribersCount,
        botHasAdmin: true,
        status: "approved"
      };
      await publishPlatformFreePromo(prev.id, approvedChannel);
      if (ownerId) {
        await notifyChannelApprovedReferral({
          ownerId,
          channelId: String(prev.id),
          chatId: prev.chatId || prev.chat_id || channelDocId,
          channelTitle: nextTitle || chat.username || String(prev.id),
          language: prev.language || prev.lang || "en",
          referralUrl: buildReferralLink(ownerId),
          translationKey: "channel_approved_referral_notice"
        });
      }
    }
  } catch (err) {
    console.error("[TG Ads handleBotMyChatMemberUpdate Error]:", err?.message || err);
  }
}

export async function handleBotMyChatMemberUpdate(update) {
  const channelKey = update?.chat?.id ? String(update.chat.id) : "";
  if (!channelKey) {
    return processBotMyChatMemberUpdate(update);
  }
  const existing = inFlightChatMemberUpdates.get(channelKey);
  if (existing) {
    return existing;
  }
  const task = processBotMyChatMemberUpdate(update).finally(() => {
    if (inFlightChatMemberUpdates.get(channelKey) === task) {
      inFlightChatMemberUpdates.delete(channelKey);
    }
  });
  inFlightChatMemberUpdates.set(channelKey, task);
  return task;
}

export async function setupWebhookHandler(req, res, next) {
  try {
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim();
    const protocol = forwardedProto || req.protocol || "https";
    const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").trim();

    if (!host) {
      return res.status(400).json({ error: "Unable to determine host for webhook URL" });
    }

    const webhookUrl = `${protocol}://${host}/api/bot/webhook`;
    const allowedUpdates = [
      "my_chat_member",
      "chat_member",
      "message",
      "inline_query",
      "callback_query"
    ];

    const setResult = await telegramApi("setWebhook", {
      url: webhookUrl,
      allowed_updates: allowedUpdates
    });
    const webhookInfo = await telegramApi("getWebhookInfo");

    return res.status(200).json({
      success: true,
      platform: "TG Ads",
      webhookUrl,
      allowedUpdates,
      setWebhook: setResult,
      webhookInfo
    });
  } catch (err) {
    return next(err);
  }
}

export async function telegramWebhookHandler(req, res, next) {
  try {
    const update = req.body || {};

    if (update.my_chat_member) {
      await handleBotMyChatMemberUpdate(update.my_chat_member);
    }

    if (update.inline_query && BOT_TOKEN && update.inline_query.from?.id) {
      const iq = update.inline_query;
      const rawQuery = String(iq.query || "").trim();
      const refCode = rawQuery.startsWith("ref_")
        ? normalizeReferralCode(rawQuery)
        : String(iq.from.id);
      const userLang = resolveCommandLanguage(iq.from.id, iq.from.language_code);

      await telegramApi("answerInlineQuery", {
        inline_query_id: iq.id,
        cache_time: 15,
        is_personal: true,
        results: [
          {
            type: "article",
            id: `invite_${refCode}`,
            title: pickText("inline_title", userLang),
            description: pickText("inline_description", userLang),
            input_message_content: {
              message_text: buildReferralLink(refCode),
              parse_mode: "HTML",
              disable_web_page_preview: false
            },
            reply_markup: buildOpenButtonMarkup(refCode)
          }
        ]
      }).catch(() => {});
    }

    if (update.message?.text && BOT_TOKEN && update.message.from?.id) {
      const msg = update.message;
      const text = msg.text.trim();
      const userId = String(msg.from.id);

      if (text.startsWith("/channels")) {
        await sendChannelsSummaryCommand(msg.chat.id, userId, msg.from.language_code);
      } else if (text.startsWith("/start") || text.startsWith("/help")) {
        const parts = text.split(/\s+/);
        let referrerId = null;
        if (parts[1] && parts[1].startsWith("ref_")) {
          const normalized = normalizeReferralCode(parts[1]);
          if (normalized && normalized !== userId) {
            referrerId = normalized;
          }
        }

        const existingUserRes = await query(
          `SELECT telegram_user_id, language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
          [userId]
        );
        const isNewUser = existingUserRes.rows.length === 0;

        await ensureUserDoc(userId, {
          telegram_user_id: userId,
          telegramId: userId,
          username: msg.from.username || "",
          firstName: msg.from.first_name || "User",
          lastName: msg.from.last_name || "",
          languageCode: msg.from.language_code || "en",
          ...(isNewUser && referrerId ? { referredBy: referrerId } : {})
        });

        if (isNewUser && referrerId) {
          const refRes = await query(
            `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
            [referrerId]
          );
          if (refRes.rows.length > 0) {
            const refLang = resolveCommandLanguage(referrerId, refRes.rows[0]?.language_code);
            await sendSystemNotification(
              referrerId,
              pickText("referral_title", refLang),
              pickText("referral_body", refLang),
              NOTIFICATION_TYPES.REFERRAL
            );
          }
        }
      }
    }

    triggerPassiveMonitoringIfDue().catch(() => {});
    return res.status(200).json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

export { notifyChannelArchiveBlocked };
