// bot/botNotifications.js - TG Ads multilingual notification dispatcher & delivery service
import crypto from "crypto";
import { BOT_TOKEN, ADMIN_IDS, TG_RATE_LIMIT_CONFIG, WEBAPP_URL } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { bot, telegramApi } from "./telegramBot.js";
import {
  formatQuickAdCaption,
  buildQuickAdInlineButtons,
  sanitizeCustomCtaLabel
} from "../services/quickAdFormatterService.js";

const NOTIFICATION_BATCH_SIZE = Math.max(
  1,
  Math.min(20, TG_RATE_LIMIT_CONFIG.maxConcurrentRequests || 8)
);
const NOTIFICATION_BATCH_DELAY_MS = TG_RATE_LIMIT_CONFIG.batchDelayMs || 150;
const DELIVERED_DEDUPE_TTL_MS = 30000;
const recentDeliveries = new Map();
const telegramTargetCooldowns = new Map();

export const SUPPORTED_NOTIFICATION_LANGS = Object.freeze([
  "ar", "en", "zh", "hi", "es", "fr", "bn", "pt", "id", "ur",
  "ru", "de", "ja", "pcm", "mr", "vi", "te", "sw", "tr"
]);

const SUPPORTED_LANG_SET = new Set(SUPPORTED_NOTIFICATION_LANGS);

export const NOTIFICATION_TYPES = Object.freeze({
  INFO: "info",
  WARNING: "warning",
  ADMIN: "admin",
  REFERRAL: "referral",
  BUDGET_REWARD_CLAIMABLE: "budget_reward_claimable",
  BUDGET_REWARD_CLAIMED: "budget_reward_claimed",
  CHANNEL_APPROVED: "channel_approved",
  CHANNEL_TITLE_CHANGED: "channel_title_changed",
  CHANNEL_SUBSCRIBER_DROP: "channel_subscriber_drop",
  CHANNEL_ADMIN_LOST: "channel_admin_lost",
  CHANNEL_ARCHIVED_BLOCKED: "channel_archived_blocked",
  QUICK_AD_CREATED: "quick_ad_created",
  QUICK_AD_PUBLISHED: "quick_ad_published"
});

const PUBLISHER_CHAT_SUPPRESSED_TYPES = new Set([
  NOTIFICATION_TYPES.CHANNEL_TITLE_CHANGED,
  NOTIFICATION_TYPES.CHANNEL_SUBSCRIBER_DROP,
  NOTIFICATION_TYPES.CHANNEL_ADMIN_LOST,
  NOTIFICATION_TYPES.CHANNEL_ARCHIVED_BLOCKED,
  NOTIFICATION_TYPES.QUICK_AD_PUBLISHED
]);

const NOTIFICATION_MESSAGES = Object.freeze({
  channel_approved_referral_notice: {
    ar: {
      defaultTitle: "القناة",
      title: "تم اعتماد قناتك بنجاح",
      body: (channelTitle, referralUrl) =>
        `تم اعتماد قناتك ${channelTitle} بنجاح! قام البوت تلقائياً بنشر رابط الإحالة ${referralUrl} داخل القناة لبدء احتساب إحالاتك وأرباحك، وستحصل على 10% من أرباح الإحالة.`
    },
    en: {
      defaultTitle: "Channel",
      title: "Your Channel Has Been Approved",
      body: (channelTitle, referralUrl) =>
        `Your channel ${channelTitle} has been approved! The bot automatically posted your referral link ${referralUrl} in the channel to track referrals and earnings, and you will earn 10% of referral earnings.`
    },
    zh: {
      defaultTitle: "频道",
      title: "您的频道已获批准",
      body: (channelTitle, referralUrl) =>
        `您的频道 ${channelTitle} 已获批准！机器人已自动在频道内发布您的推荐链接 ${referralUrl} 以开始统计推荐和收益，您将获得 10% 的推荐收益。`
    },
    hi: {
      defaultTitle: "चैनल",
      title: "आपका चैनल स्वीकृत हो गया है",
      body: (channelTitle, referralUrl) =>
        `आपका चैनल ${channelTitle} स्वीकृत हो गया है! रेफ़रल और कमाई ट्रैक करने के लिए बॉट ने चैनल में आपका रेफ़रल लिंक ${referralUrl} स्वतः पोस्ट कर दिया है, और आपको रेफ़रल कमाई का 10% मिलेगा।`
    },
    es: {
      defaultTitle: "Canal",
      title: "Tu canal ha sido aprobado",
      body: (channelTitle, referralUrl) =>
        `¡Tu canal ${channelTitle} ha sido aprobado! El bot publicó automáticamente tu enlace de referido ${referralUrl} en el canal para registrar referidos y ganancias, y recibirás el 10% de las ganancias por referidos.`
    },
    fr: {
      defaultTitle: "Chaîne",
      title: "Votre chaîne a été approuvée",
      body: (channelTitle, referralUrl) =>
        `Votre chaîne ${channelTitle} a été approuvée ! Le bot a publié automatiquement votre lien de parrainage ${referralUrl} dans la chaîne pour suivre les parrainages et gains, et vous recevrez 10% des gains de parrainage.`
    },
    pt: {
      defaultTitle: "Canal",
      title: "Seu canal foi aprovado",
      body: (channelTitle, referralUrl) =>
        `Seu canal ${channelTitle} foi aprovado! O bot publicou automaticamente seu link de indicação ${referralUrl} no canal para acompanhar indicações e ganhos, e você receberá 10% dos ganhos de indicação.`
    },
    bn: {
      defaultTitle: "চ্যানেল",
      title: "আপনার চ্যানেল অনুমোদিত হয়েছে",
      body: (channelTitle, referralUrl) =>
        `আপনার চ্যানেল ${channelTitle} অনুমোদিত হয়েছে! রেফারেল ও আয় গণনা শুরু করতে বট চ্যানেলে আপনার রেফারেল লিংক ${referralUrl} স্বয়ংক্রিয়ভাবে প্রকাশ করেছে, এবং আপনি রেফারেল আয়ের 10% পাবেন।`
    },
    ru: {
      defaultTitle: "Канал",
      title: "Ваш канал одобрен",
      body: (channelTitle, referralUrl) =>
        `Ваш канал ${channelTitle} одобрен! Бот автоматически опубликовал вашу реферальную ссылку ${referralUrl} в канале для учёта рефералов и дохода, и вы будете получать 10% от реферального дохода.`
    },
    ur: {
      defaultTitle: "چینل",
      title: "آپ کا چینل منظور ہو گیا ہے",
      body: (channelTitle, referralUrl) =>
        `آپ کا چینل ${channelTitle} منظور ہو گیا ہے! ریفرلز اور آمدنی کا حساب شروع کرنے کے لیے بوٹ نے چینل میں آپ کا ریفرل لنک ${referralUrl} خودکار طور پر شائع کر دیا ہے، اور آپ کو ریفرل آمدنی کا 10% ملے گا۔`
    },
    id: {
      defaultTitle: "Kanal",
      title: "Saluran Anda telah disetujui",
      body: (channelTitle, referralUrl) =>
        `Saluran ${channelTitle} Anda telah disetujui! Bot otomatis memposting tautan referral ${referralUrl} di saluran untuk melacak referral dan pendapatan, dan Anda akan mendapatkan 10% dari pendapatan referral.`
    },
    pcm: {
      defaultTitle: "Channel",
      title: "Dem Don Approve Your Channel",
      body: (channelTitle, referralUrl) =>
        `Dem don approve your channel ${channelTitle}! Bot don automatically post your referral link ${referralUrl} inside di channel to start count referrals and earnings, and you go get 10% of referral earnings.`
    },
    ja: {
      defaultTitle: "チャンネル",
      title: "チャンネルが承認されました",
      body: (channelTitle, referralUrl) =>
        `チャンネル ${channelTitle} が承認されました！紹介と収益を集計するため、ボットがチャンネル内に紹介リンク ${referralUrl} を自動投稿しました。紹介収益の 10% を獲得できます。`
    },
    de: {
      defaultTitle: "Kanal",
      title: "Dein Kanal wurde genehmigt",
      body: (channelTitle, referralUrl) =>
        `Dein Kanal ${channelTitle} wurde genehmigt! Der Bot hat deinen Empfehlungslink ${referralUrl} automatisch im Kanal veröffentlicht, um Empfehlungen und Einnahmen zu erfassen, und du erhältst 10% der Empfehlungseinnahmen.`
    },
    te: {
      defaultTitle: "ఛానెల్",
      title: "మీ ఛానెల్ ఆమోదించబడింది",
      body: (channelTitle, referralUrl) =>
        `మీ ఛానెల్ ${channelTitle} ఆమోదించబడింది! రెఫరల్స్ మరియు ఆదాయాలను లెక్కించడానికి బాట్ ఛానెల్‌లో మీ రెఫరల్ లింక్ ${referralUrl} ను స్వయంచాలకంగా పోస్ట్ చేసింది, మరియు మీకు రెఫరల్ ఆదాయంలో 10% లభిస్తుంది.`
    },
    vi: {
      defaultTitle: "Kênh",
      title: "Kênh của bạn đã được duyệt",
      body: (channelTitle, referralUrl) =>
        `Kênh ${channelTitle} của bạn đã được duyệt! Bot đã tự động đăng liên kết giới thiệu ${referralUrl} vào kênh để ghi nhận lượt giới thiệu và doanh thu, và bạn sẽ nhận 10% doanh thu giới thiệu.`
    },
    mr: {
      defaultTitle: "चॅनेल",
      title: "तुमचे चॅनेल मंजूर झाले आहे",
      body: (channelTitle, referralUrl) =>
        `तुमचे चॅनेल ${channelTitle} मंजूर झाले आहे! रेफरल्स आणि कमाई मोजण्यासाठी बॉटने चॅनेलमध्ये तुमची रेफरल लिंक ${referralUrl} आपोआप पोस्ट केली आहे, आणि तुम्हाला रेफरल कमाईतील 10% मिळतील.`
    },
    tr: {
      defaultTitle: "Kanal",
      title: "Kanalınız onaylandı",
      body: (channelTitle, referralUrl) =>
        `${channelTitle} kanalınız onaylandı! Yönlendirmeleri ve kazançları saymak için bot, referans bağlantınız ${referralUrl} bilgisini kanalda otomatik paylaştı ve referans kazançlarının 10% kısmını alacaksınız.`
    },
    sw: {
      defaultTitle: "Kituo",
      title: "Kituo chako kimeidhinishwa",
      body: (channelTitle, referralUrl) =>
        `Kituo chako ${channelTitle} kimeidhinishwa! Boti imechapisha kiotomatiki kiungo chako cha rufaa ${referralUrl} ndani ya kituo ili kuanza kuhesabu rufaa na mapato, na utapata 10% ya mapato ya rufaa.`
    }
  },

  quick_ad_created: {
    ar: {
      defaultTitle: "إعلان سريع",
      defaultUrl: "غير محدد",
      title: "تم إنشاء حملة Quick Ad بنجاح",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `تم تجهيز إعلانك السريع "${campaignTitle}" بميزانية $${budgetFormatted} في TG Ads.\n` +
        `• رابط الوجهة: ${targetUrl}\n` +
        `• جاهز للنشر المباشر في القنوات المتوافقة.`
    },
    en: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Not specified",
      title: "Quick Ad Campaign Created",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Your Quick Ad "${campaignTitle}" is ready with a $${budgetFormatted} budget in TG Ads.\n` +
        `• Destination URL: ${targetUrl}\n` +
        `• Ready for delivery in eligible channels.`
    },
    zh: {
      defaultTitle: "快速广告",
      defaultUrl: "未指定",
      title: "Quick Ad 广告系列已创建",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `您的 Quick Ad“${campaignTitle}”已在 TG Ads 准备好，预算为 $${budgetFormatted}。\n` +
        `• 目标链接：${targetUrl}\n` +
        `• 已可投放在符合条件的频道中。`
    },
    hi: {
      defaultTitle: "क्विक ऐड",
      defaultUrl: "निर्दिष्ट नहीं",
      title: "Quick Ad अभियान बनाया गया",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `आपका Quick Ad "${campaignTitle}" TG Ads में $${budgetFormatted} बजट के साथ तैयार है।\n` +
        `• गंतव्य लिंक: ${targetUrl}\n` +
        `• योग्य चैनलों में डिलीवरी के लिए तैयार।`
    },
    es: {
      defaultTitle: "Quick Ad",
      defaultUrl: "No especificado",
      title: "Campaña Quick Ad creada",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Tu Quick Ad "${campaignTitle}" está listo con un presupuesto de $${budgetFormatted} en TG Ads.\n` +
        `• URL de destino: ${targetUrl}\n` +
        `• Listo para publicarse en canales compatibles.`
    },
    fr: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Non spécifié",
      title: "Campagne Quick Ad créée",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Votre Quick Ad « ${campaignTitle} » est prêt avec un budget de $${budgetFormatted} sur TG Ads.\n` +
        `• URL de destination : ${targetUrl}\n` +
        `• Prêt pour diffusion sur les chaînes éligibles.`
    },
    bn: {
      defaultTitle: "কুইক অ্যাড",
      defaultUrl: "নির্দিষ্ট নয়",
      title: "Quick Ad ক্যাম্পেইন তৈরি হয়েছে",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `TG Ads-এ আপনার Quick Ad "${campaignTitle}" $${budgetFormatted} বাজেটসহ প্রস্তুত।\n` +
        `• গন্তব্য লিংক: ${targetUrl}\n` +
        `• উপযুক্ত চ্যানেলে প্রকাশের জন্য প্রস্তুত।`
    },
    pt: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Não especificado",
      title: "Campanha Quick Ad criada",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Seu Quick Ad "${campaignTitle}" está pronto com orçamento de $${budgetFormatted} no TG Ads.\n` +
        `• URL de destino: ${targetUrl}\n` +
        `• Pronto para entrega em canais elegíveis.`
    },
    id: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Tidak ditentukan",
      title: "Kampanye Quick Ad Dibuat",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Quick Ad "${campaignTitle}" Anda siap dengan anggaran $${budgetFormatted} di TG Ads.\n` +
        `• URL Tujuan: ${targetUrl}\n` +
        `• Siap dikirim ke kanal yang memenuhi syarat.`
    },
    ur: {
      defaultTitle: "کوئیک ایڈ",
      defaultUrl: "غیر متعین",
      title: "Quick Ad مہم بن گئی",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `آپ کا Quick Ad "${campaignTitle}" TG Ads میں $${budgetFormatted} بجٹ کے ساتھ تیار ہے۔\n` +
        `• ہدف لنک: ${targetUrl}\n` +
        `• اہل چینلز میں اشاعت کے لیے تیار۔`
    },
    ru: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Не указан",
      title: "Кампания Quick Ad создана",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Ваш Quick Ad «${campaignTitle}» готов с бюджетом $${budgetFormatted} в TG Ads.\n` +
        `• Целевой URL: ${targetUrl}\n` +
        `• Готов к показу в подходящих каналах.`
    },
    de: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Nicht angegeben",
      title: "Quick-Ad-Kampagne erstellt",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Ihr Quick Ad „${campaignTitle}“ ist mit einem Budget von $${budgetFormatted} in TG Ads bereit.\n` +
        `• Ziel-URL: ${targetUrl}\n` +
        `• Bereit für die Auslieferung in passenden Kanälen.`
    },
    ja: {
      defaultTitle: "クイック広告",
      defaultUrl: "未指定",
      title: "Quick Ad キャンペーンを作成しました",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `TG Ads で Quick Ad「${campaignTitle}」（予算 $${budgetFormatted}）の準備が完了しました。\n` +
        `• リンク先URL: ${targetUrl}\n` +
        `• 対象チャンネルへの配信が可能です。`
    },
    pcm: {
      defaultTitle: "Quick Ad",
      defaultUrl: "No link set",
      title: "Quick Ad Campaign Don Ready",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Your Quick Ad "${campaignTitle}" don ready with $${budgetFormatted} budget for TG Ads.\n` +
        `• Target Link: ${targetUrl}\n` +
        `• E fit run for channels wey match.`
    },
    mr: {
      defaultTitle: "क्विक अ‍ॅड",
      defaultUrl: "निर्दिष्ट नाही",
      title: "Quick Ad मोहीम तयार झाली",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `TG Ads मध्ये तुमची Quick Ad "${campaignTitle}" $${budgetFormatted} बजेटसह तयार आहे.\n` +
        `• लक्ष्य लिंक: ${targetUrl}\n` +
        `• पात्र चॅनेलवर पाठवण्यासाठी सज्ज.`
    },
    vi: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Chưa chỉ định",
      title: "Đã tạo chiến dịch Quick Ad",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Quick Ad "${campaignTitle}" của bạn đã sẵn sàng với ngân sách $${budgetFormatted} trên TG Ads.\n` +
        `• Liên kết đích: ${targetUrl}\n` +
        `• Sẵn sàng phân phối tới các kênh phù hợp.`
    },
    te: {
      defaultTitle: "క్విక్ యాడ్",
      defaultUrl: "పేర్కొనలేదు",
      title: "Quick Ad ప్రచారం రూపొందించబడింది",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `TG Ads లో మీ Quick Ad "${campaignTitle}" $${budgetFormatted} బడ్జెట్‌తో సిద్ధంగా ఉంది.\n` +
        `• గమ్యస్థాన లింక్: ${targetUrl}\n` +
        `• అర్హతగల ఛానెల్‌లలో ప్రసారానికి సిద్ధం.`
    },
    sw: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Haijabainishwa",
      title: "Kampeni ya Quick Ad Imeundwa",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `Quick Ad yako "${campaignTitle}" iko tayari na bajeti ya $${budgetFormatted} kwenye TG Ads.\n` +
        `• Kiungo lengwa: ${targetUrl}\n` +
        `• Tayari kutumwa kwenye chaneli zinazostahiki.`
    },
    tr: {
      defaultTitle: "Quick Ad",
      defaultUrl: "Belirtilmedi",
      title: "Quick Ad Kampanyası Oluşturuldu",
      body: (campaignTitle, budgetFormatted, targetUrl) =>
        `TG Ads'te "${campaignTitle}" Quick Ad kampanyanız $${budgetFormatted} bütçeyle hazır.\n` +
        `• Hedef Bağlantı: ${targetUrl}\n` +
        `• Uygun kanallarda yayına hazır.`
    }
  },

  quick_ad_published: {
    ar: {
      defaultTitle: "إعلان سريع",
      defaultChannel: "القناة",
      title: "تم نشر إعلان Quick Ad في قناتك",
      body: (campaignTitle, channelTitle) =>
        `تم نشر الإعلان السريع "${campaignTitle}" في قناة ${channelTitle} عبر TG Ads.\n` +
        `• تتبع المشاهدات مفعّل تلقائياً.`
    },
    en: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Channel",
      title: "Quick Ad Published to Your Channel",
      body: (campaignTitle, channelTitle) =>
        `The Quick Ad "${campaignTitle}" has been published to ${channelTitle} via TG Ads.\n` +
        `• View tracking is enabled automatically.`
    },
    zh: {
      defaultTitle: "快速广告",
      defaultChannel: "频道",
      title: "Quick Ad 已发布到您的频道",
      body: (campaignTitle, channelTitle) =>
        `Quick Ad“${campaignTitle}”已通过 TG Ads 发布到 ${channelTitle}。\n` +
        `• 浏览量统计已自动开启。`
    },
    hi: {
      defaultTitle: "क्विक ऐड",
      defaultChannel: "चैनल",
      title: "आपके चैनल पर Quick Ad प्रकाशित हुआ",
      body: (campaignTitle, channelTitle) =>
        `TG Ads के माध्यम से Quick Ad "${campaignTitle}" को ${channelTitle} पर प्रकाशित किया गया है।\n` +
        `• व्यू ट्रैकिंग अपने आप चालू है।`
    },
    es: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Canal",
      title: "Quick Ad publicado en tu canal",
      body: (campaignTitle, channelTitle) =>
        `El Quick Ad "${campaignTitle}" se ha publicado en ${channelTitle} a través de TG Ads.\n` +
        `• El seguimiento de vistas está activado automáticamente.`
    },
    fr: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Chaîne",
      title: "Quick Ad publié sur votre chaîne",
      body: (campaignTitle, channelTitle) =>
        `Le Quick Ad « ${campaignTitle} » a été publié sur ${channelTitle} via TG Ads.\n` +
        `• Le suivi des vues est activé automatiquement.`
    },
    bn: {
      defaultTitle: "কুইক অ্যাড",
      defaultChannel: "চ্যানেল",
      title: "আপনার চ্যানেলে Quick Ad প্রকাশিত হয়েছে",
      body: (campaignTitle, channelTitle) =>
        `TG Ads-এর মাধ্যমে Quick Ad "${campaignTitle}" ${channelTitle} চ্যানেলে প্রকাশিত হয়েছে।\n` +
        `• ভিউ ট্র্যাকিং স্বয়ংক্রিয়ভাবে সক্রিয় আছে।`
    },
    pt: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Canal",
      title: "Quick Ad publicado no seu canal",
      body: (campaignTitle, channelTitle) =>
        `O Quick Ad "${campaignTitle}" foi publicado em ${channelTitle} pelo TG Ads.\n` +
        `• O rastreamento de visualizações está ativado automaticamente.`
    },
    id: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Kanal",
      title: "Quick Ad Dipublikasikan ke Kanal Anda",
      body: (campaignTitle, channelTitle) =>
        `Quick Ad "${campaignTitle}" telah dipublikasikan ke ${channelTitle} melalui TG Ads.\n` +
        `• Pelacakan tayangan aktif secara otomatis.`
    },
    ur: {
      defaultTitle: "کوئیک ایڈ",
      defaultChannel: "چینل",
      title: "آپ کے چینل پر Quick Ad شائع ہو گیا",
      body: (campaignTitle, channelTitle) =>
        `TG Ads کے ذریعے Quick Ad "${campaignTitle}" ${channelTitle} پر شائع کر دیا گیا ہے۔\n` +
        `• ویوز ٹریکنگ خود بخود فعال ہے۔`
    },
    ru: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Канал",
      title: "Quick Ad опубликован в вашем канале",
      body: (campaignTitle, channelTitle) =>
        `Quick Ad «${campaignTitle}» опубликован в ${channelTitle} через TG Ads.\n` +
        `• Отслеживание просмотров включено автоматически.`
    },
    de: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Kanal",
      title: "Quick Ad in Ihrem Kanal veröffentlicht",
      body: (campaignTitle, channelTitle) =>
        `Der Quick Ad „${campaignTitle}“ wurde über TG Ads in ${channelTitle} veröffentlicht.\n` +
        `• Das Aufruf-Tracking ist automatisch aktiviert.`
    },
    ja: {
      defaultTitle: "クイック広告",
      defaultChannel: "チャンネル",
      title: "チャンネルに Quick Ad が公開されました",
      body: (campaignTitle, channelTitle) =>
        `TG Ads を通じて Quick Ad「${campaignTitle}」が ${channelTitle} に公開されました。\n` +
        `• 閲覧トラッキングは自動的に有効化されています。`
    },
    pcm: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Channel",
      title: "Quick Ad Don Enter Your Channel",
      body: (campaignTitle, channelTitle) =>
        `TG Ads don publish Quick Ad "${campaignTitle}" for ${channelTitle}.\n` +
        `• View counting dey run automatically.`
    },
    mr: {
      defaultTitle: "क्विक अ‍ॅड",
      defaultChannel: "चॅनेल",
      title: "तुमच्या चॅनेलवर Quick Ad प्रकाशित झाला",
      body: (campaignTitle, channelTitle) =>
        `TG Ads द्वारे Quick Ad "${campaignTitle}" ${channelTitle} वर प्रकाशित केला आहे.\n` +
        `• व्ह्यू ट्रॅकिंग आपोआप सुरू आहे.`
    },
    vi: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Kênh",
      title: "Quick Ad đã xuất bản lên kênh của bạn",
      body: (campaignTitle, channelTitle) =>
        `Quick Ad "${campaignTitle}" đã được xuất bản lên ${channelTitle} qua TG Ads.\n` +
        `• Theo dõi lượt xem được bật tự động.`
    },
    te: {
      defaultTitle: "క్విక్ యాడ్",
      defaultChannel: "ఛానెల్",
      title: "మీ ఛానెల్‌లో Quick Ad ప్రచురించబడింది",
      body: (campaignTitle, channelTitle) =>
        `TG Ads ద్వారా Quick Ad "${campaignTitle}" ${channelTitle} లో ప్రచురించబడింది.\n` +
        `• వీక్షణ ట్రాకింగ్ స్వయంచాలకంగా ప్రారంభించబడింది.`
    },
    sw: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Chaneli",
      title: "Quick Ad Imechapishwa Kwenye Chaneli Yako",
      body: (campaignTitle, channelTitle) =>
        `Quick Ad "${campaignTitle}" imechapishwa kwenye ${channelTitle} kupitia TG Ads.\n` +
        `• Ufuatiliaji wa watazamaji umewashwa kiotomatiki.`
    },
    tr: {
      defaultTitle: "Quick Ad",
      defaultChannel: "Kanal",
      title: "Quick Ad Kanalınızda Yayınlandı",
      body: (campaignTitle, channelTitle) =>
        `"${campaignTitle}" Quick Ad kampanyası TG Ads üzerinden ${channelTitle} kanalında yayınlandı.\n` +
        `• Görüntülenme takibi otomatik olarak etkinleştirildi.`
    }
  },

  budget_reward_claimable: {
    ar: {
      defaultTitle: "الحملة الإعلانية",
      title: "مكافأة استهلاك الميزانية جاهزة للمطالبة",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `تم استهلاك ميزانية حملتك "${campaignTitle}" ($${budgetFormatted}) في TG Ads بالكامل.\n` +
        `• نسبة المكافأة: ${pctFormatted}%\n` +
        `• قيمة المكافأة المتاحة: $${rewardFormatted}\n` +
        `يمكنك التوجه إلى المحفظة والضغط على "إضافة المكافأة إلى الرصيد" لإضافتها إلى رصيدك الإعلاني.`
    },
    en: {
      defaultTitle: "Campaign",
      title: "Budget Spend Reward Ready to Claim",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Your campaign "${campaignTitle}" ($${budgetFormatted}) has fully spent its budget in TG Ads.\n` +
        `• Reward rate: ${pctFormatted}%\n` +
        `• Claimable reward: $${rewardFormatted}\n` +
        `Open Wallet and tap "Claim Reward to Balance" to credit your ad balance.`
    },
    zh: {
      defaultTitle: "广告系列",
      title: "预算消耗奖励已可领取",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `您在 TG Ads 的广告系列“${campaignTitle}”（$${budgetFormatted}）已用完预算。\n` +
        `• 奖励比例：${pctFormatted}%\n` +
        `• 可领取奖励：$${rewardFormatted}\n` +
        `打开钱包并点击“Claim Reward to Balance”即可入账。`
    },
    hi: {
      defaultTitle: "अभियान",
      title: "बजट खर्च रिवॉर्ड क्लेम करने के लिए तैयार",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads में आपका अभियान "${campaignTitle}" ($${budgetFormatted}) अपना पूरा बजट खर्च कर चुका है।\n` +
        `• रिवॉर्ड दर: ${pctFormatted}%\n` +
        `• दावा करने योग्य रिवॉर्ड: $${rewardFormatted}\n` +
        `वॉलेट खोलें और "Claim Reward to Balance" पर टैप करें।`
    },
    es: {
      defaultTitle: "Campaña",
      title: "Recompensa por gasto lista para reclamar",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Tu campaña "${campaignTitle}" ($${budgetFormatted}) agotó su presupuesto en TG Ads.\n` +
        `• Tasa de recompensa: ${pctFormatted}%\n` +
        `• Recompensa reclamable: $${rewardFormatted}\n` +
        `Abre Billetera y toca "Claim Reward to Balance" para acreditarla.`
    },
    fr: {
      defaultTitle: "Campagne",
      title: "Récompense de budget prête à être réclamée",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Votre campagne « ${campaignTitle} » ($${budgetFormatted}) a entièrement consommé son budget sur TG Ads.\n` +
        `• Taux de récompense : ${pctFormatted}%\n` +
        `• Récompense disponible : $${rewardFormatted}\n` +
        `Ouvrez Portefeuille et appuyez sur « Claim Reward to Balance ».`
    },
    bn: {
      defaultTitle: "ক্যাম্পেইন",
      title: "বাজেট ব্যয় রিওয়ার্ড দাবি করার জন্য প্রস্তুত",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads-এ আপনার ক্যাম্পেইন "${campaignTitle}" ($${budgetFormatted}) সম্পূর্ণ বাজেট ব্যয় করেছে।\n` +
        `• রিওয়ার্ড হার: ${pctFormatted}%\n` +
        `• দাবিযোগ্য রিওয়ার্ড: $${rewardFormatted}\n` +
        `ওয়ালেট খুলে "Claim Reward to Balance" চাপুন।`
    },
    pt: {
      defaultTitle: "Campanha",
      title: "Recompensa de orçamento pronta para resgate",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Sua campanha "${campaignTitle}" ($${budgetFormatted}) consumiu todo o orçamento no TG Ads.\n` +
        `• Taxa de recompensa: ${pctFormatted}%\n` +
        `• Recompensa disponível: $${rewardFormatted}\n` +
        `Abra a Carteira e toque em "Claim Reward to Balance".`
    },
    id: {
      defaultTitle: "Kampanye",
      title: "Hadiah Konsumsi Anggaran Siap Diklaim",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Kampanye "${campaignTitle}" ($${budgetFormatted}) telah menghabiskan seluruh anggaran di TG Ads.\n` +
        `• Persentase hadiah: ${pctFormatted}%\n` +
        `• Hadiah dapat diklaim: $${rewardFormatted}\n` +
        `Buka Dompet lalu ketuk "Claim Reward to Balance".`
    },
    ur: {
      defaultTitle: "مہم",
      title: "بجٹ خرچ کا انعام کلیم کرنے کے لیے تیار",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads میں آپ کی مہم "${campaignTitle}" ($${budgetFormatted}) کا بجٹ مکمل خرچ ہو گیا ہے۔\n` +
        `• انعام کی شرح: ${pctFormatted}%\n` +
        `• قابلِ دعویٰ انعام: $${rewardFormatted}\n` +
        `والیٹ کھول کر "Claim Reward to Balance" دبائیں۔`
    },
    ru: {
      defaultTitle: "Кампания",
      title: "Награда за расход бюджета готова к получению",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Кампания «${campaignTitle}» ($${budgetFormatted}) полностью израсходовала бюджет в TG Ads.\n` +
        `• Ставка награды: ${pctFormatted}%\n` +
        `• Доступно к получению: $${rewardFormatted}\n` +
        `Откройте Кошелёк и нажмите «Claim Reward to Balance».`
    },
    de: {
      defaultTitle: "Kampagne",
      title: "Budget-Prämie bereit zum Abrufen",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Ihre Kampagne „${campaignTitle}“ ($${budgetFormatted}) hat ihr Budget in TG Ads vollständig verbraucht.\n` +
        `• Prämienrate: ${pctFormatted}%\n` +
        `• Verfügbare Prämie: $${rewardFormatted}\n` +
        `Öffnen Sie Wallet und tippen Sie auf „Claim Reward to Balance“.`
    },
    ja: {
      defaultTitle: "キャンペーン",
      title: "予算消化リワードを受け取れます",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads のキャンペーン「${campaignTitle}」（$${budgetFormatted}）の予算消化が完了しました。\n` +
        `• リワード率: ${pctFormatted}%\n` +
        `• 受け取り可能額: $${rewardFormatted}\n` +
        `ウォレットから「Claim Reward to Balance」を押してください。`
    },
    pcm: {
      defaultTitle: "Campaign",
      title: "Budget Reward Ready Make You Claim",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Your campaign "${campaignTitle}" ($${budgetFormatted}) don finish im budget for TG Ads.\n` +
        `• Reward rate: ${pctFormatted}%\n` +
        `• Reward wey you fit claim: $${rewardFormatted}\n` +
        `Open Wallet press "Claim Reward to Balance" to add am.`
    },
    mr: {
      defaultTitle: "मोहीम",
      title: "बजेट खर्च रिवॉर्ड दावा करण्यासाठी तयार",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads मध्ये "${campaignTitle}" ($${budgetFormatted}) मोहिमेचे पूर्ण बजेट खर्च झाले आहे.\n` +
        `• रिवॉर्ड दर: ${pctFormatted}%\n` +
        `• दावा करण्यायोग्य रिवॉर्ड: $${rewardFormatted}\n` +
        `वॉलेट उघडून "Claim Reward to Balance" वर टॅप करा.`
    },
    vi: {
      defaultTitle: "Chiến dịch",
      title: "Phần thưởng chi tiêu ngân sách sẵn sàng nhận",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Chiến dịch "${campaignTitle}" ($${budgetFormatted}) đã dùng hết ngân sách trên TG Ads.\n` +
        `• Tỷ lệ thưởng: ${pctFormatted}%\n` +
        `• Phần thưởng có thể nhận: $${rewardFormatted}\n` +
        `Mở Ví và nhấn "Claim Reward to Balance".`
    },
    te: {
      defaultTitle: "ప్రచారం",
      title: "బడ్జెట్ ఖర్చు రివార్డ్ క్లెయిమ్ చేయడానికి సిద్ధం",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads లో మీ ప్రచారం "${campaignTitle}" ($${budgetFormatted}) పూర్తి బడ్జెట్‌ను ఖర్చు చేసింది.\n` +
        `• రివార్డ్ శాతం: ${pctFormatted}%\n` +
        `• క్లెయిమ్ చేయగల రివార్డ్: $${rewardFormatted}\n` +
        `వాలెట్ తెరిచి "Claim Reward to Balance" నొక్కండి.`
    },
    sw: {
      defaultTitle: "Kampeni",
      title: "Zawadi ya Bajeti Tayari Kudaiwa",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `Kampeni yako "${campaignTitle}" ($${budgetFormatted}) imemaliza bajeti kwenye TG Ads.\n` +
        `• Kiwango cha zawadi: ${pctFormatted}%\n` +
        `• Zawadi inayoweza kudaiwa: $${rewardFormatted}\n` +
        `Fungua Wallet na ubonyeze "Claim Reward to Balance".`
    },
    tr: {
      defaultTitle: "Kampanya",
      title: "Bütçe Harcama Ödülü Talep Edilebilir",
      body: (campaignTitle, budgetFormatted, pctFormatted, rewardFormatted) =>
        `TG Ads'teki "${campaignTitle}" kampanyanız ($${budgetFormatted}) bütçesini tamamladı.\n` +
        `• Ödül oranı: ${pctFormatted}%\n` +
        `• Talep edilebilir ödül: $${rewardFormatted}\n` +
        `Cüzdan'ı açıp "Claim Reward to Balance" düğmesine dokunun.`
    }
  },

  budget_reward_claimed: {
    ar: {
      defaultTitle: "الحملة الإعلانية",
      title: "تمت إضافة مكافأة الميزانية إلى الرصيد",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `تم صرف مكافأة استهلاك الميزانية (${pctFormatted}%) للحملة "${campaignTitle}" في TG Ads بقيمة $${rewardFormatted} وإضافتها إلى رصيدك الإعلاني.\n` +
        `• رصيدك الإعلاني الحالي: $${balanceFormatted}`
    },
    en: {
      defaultTitle: "Campaign",
      title: "Budget Reward Credited to Balance",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `A ${pctFormatted}% budget spend reward ($${rewardFormatted}) for "${campaignTitle}" has been credited to your TG Ads balance.\n` +
        `• Current ad balance: $${balanceFormatted}`
    },
    zh: {
      defaultTitle: "广告系列",
      title: "预算奖励已入账",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `广告系列“${campaignTitle}”的 ${pctFormatted}% 预算奖励（$${rewardFormatted}）已计入您的 TG Ads 余额。\n` +
        `• 当前广告余额：$${balanceFormatted}`
    },
    hi: {
      defaultTitle: "अभियान",
      title: "बजट रिवॉर्ड बैलेंस में जोड़ा गया",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}" के लिए ${pctFormatted}% बजट रिवॉर्ड ($${rewardFormatted}) आपके TG Ads बैलेंस में जुड़ गया है।\n` +
        `• वर्तमान विज्ञापन बैलेंस: $${balanceFormatted}`
    },
    es: {
      defaultTitle: "Campaña",
      title: "Recompensa acreditada al saldo",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Se acreditó una recompensa del ${pctFormatted}% ($${rewardFormatted}) por "${campaignTitle}" a tu saldo de TG Ads.\n` +
        `• Saldo publicitario actual: $${balanceFormatted}`
    },
    fr: {
      defaultTitle: "Campagne",
      title: "Récompense créditée sur le solde",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Une récompense de ${pctFormatted}% ($${rewardFormatted}) pour « ${campaignTitle} » a été ajoutée à votre solde TG Ads.\n` +
        `• Solde publicitaire actuel : $${balanceFormatted}`
    },
    bn: {
      defaultTitle: "ক্যাম্পেইন",
      title: "বাজেট রিওয়ার্ড ব্যালেন্সে যুক্ত হয়েছে",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}"-এর জন্য ${pctFormatted}% বাজেট রিওয়ার্ড ($${rewardFormatted}) আপনার TG Ads ব্যালেন্সে যুক্ত হয়েছে।\n` +
        `• বর্তমান বিজ্ঞাপন ব্যালেন্স: $${balanceFormatted}`
    },
    pt: {
      defaultTitle: "Campanha",
      title: "Recompensa creditada no saldo",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Uma recompensa de ${pctFormatted}% ($${rewardFormatted}) de "${campaignTitle}" foi creditada no seu saldo TG Ads.\n` +
        `• Saldo atual de anúncios: $${balanceFormatted}`
    },
    id: {
      defaultTitle: "Kampanye",
      title: "Hadiah Anggaran Masuk ke Saldo",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Hadiah anggaran ${pctFormatted}% ($${rewardFormatted}) untuk "${campaignTitle}" telah masuk ke saldo TG Ads Anda.\n` +
        `• Saldo iklan saat ini: $${balanceFormatted}`
    },
    ur: {
      defaultTitle: "مہم",
      title: "بجٹ انعام بیلنس میں شامل ہو گیا",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}" کے لیے ${pctFormatted}% بجٹ انعام ($${rewardFormatted}) آپ کے TG Ads بیلنس میں شامل کر دیا گیا ہے۔\n` +
        `• موجودہ اشتہاری بیلنس: $${balanceFormatted}`
    },
    ru: {
      defaultTitle: "Кампания",
      title: "Награда зачислена на баланс",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Награда ${pctFormatted}% ($${rewardFormatted}) за «${campaignTitle}» зачислена на ваш баланс TG Ads.\n` +
        `• Текущий рекламный баланс: $${balanceFormatted}`
    },
    de: {
      defaultTitle: "Kampagne",
      title: "Budget-Prämie gutgeschrieben",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Eine Budget-Prämie von ${pctFormatted}% ($${rewardFormatted}) für „${campaignTitle}“ wurde Ihrem TG-Ads-Guthaben gutgeschrieben.\n` +
        `• Aktuelles Werbeguthaben: $${balanceFormatted}`
    },
    ja: {
      defaultTitle: "キャンペーン",
      title: "予算リワードが残高に追加されました",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `「${campaignTitle}」の ${pctFormatted}% 予算リワード（$${rewardFormatted}）が TG Ads 残高に加算されました。\n` +
        `• 現在の広告残高: $${balanceFormatted}`
    },
    pcm: {
      defaultTitle: "Campaign",
      title: "Budget Reward Don Enter Your Balance",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `${pctFormatted}% budget reward ($${rewardFormatted}) for "${campaignTitle}" don enter your TG Ads balance.\n` +
        `• Current ad balance: $${balanceFormatted}`
    },
    mr: {
      defaultTitle: "मोहीम",
      title: "बजेट रिवॉर्ड बॅलन्समध्ये जमा झाले",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}" साठी ${pctFormatted}% बजेट रिवॉर्ड ($${rewardFormatted}) तुमच्या TG Ads बॅलन्समध्ये जमा झाले आहे.\n` +
        `• सध्याचा जाहिरात बॅलन्स: $${balanceFormatted}`
    },
    vi: {
      defaultTitle: "Chiến dịch",
      title: "Phần thưởng ngân sách đã cộng vào số dư",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Phần thưởng ngân sách ${pctFormatted}% ($${rewardFormatted}) cho "${campaignTitle}" đã được cộng vào số dư TG Ads.\n` +
        `• Số dư quảng cáo hiện tại: $${balanceFormatted}`
    },
    te: {
      defaultTitle: "ప్రచారం",
      title: "బడ్జెట్ రివార్డ్ బ్యాలెన్స్‌లో జమ అయింది",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}" కోసం ${pctFormatted}% బడ్జెట్ రివార్డ్ ($${rewardFormatted}) మీ TG Ads బ్యాలెన్స్‌లో జమ అయింది.\n` +
        `• ప్రస్తుత యాడ్ బ్యాలెన్స్: $${balanceFormatted}`
    },
    sw: {
      defaultTitle: "Kampeni",
      title: "Zawadi ya Bajeti Imeongezwa Kwenye Salio",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `Zawadi ya bajeti ya ${pctFormatted}% ($${rewardFormatted}) kwa "${campaignTitle}" imeongezwa kwenye salio lako la TG Ads.\n` +
        `• Salio la sasa la matangazo: $${balanceFormatted}`
    },
    tr: {
      defaultTitle: "Kampanya",
      title: "Bütçe Ödülü Bakiyeye Eklendi",
      body: (pctFormatted, campaignTitle, rewardFormatted, balanceFormatted) =>
        `"${campaignTitle}" için %${pctFormatted} bütçe ödülü ($${rewardFormatted}) TG Ads bakiyenize eklendi.\n` +
        `• Güncel reklam bakiyesi: $${balanceFormatted}`
    }
  },

  channel_title_changed: {
    ar: {
      defaultTitle: "القناة",
      title: "تحديث اسم القناة في TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `تم رصد تغيير اسم قناتك${handleText} خلال المزامنة الدورية.\n` +
        `• الاسم السابق: ${oldTitle}\n` +
        `• الاسم الجديد: ${newTitle}`
    },
    en: {
      defaultTitle: "Channel",
      title: "Channel Title Updated in TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `A channel title change was detected${handleText} during periodic sync.\n` +
        `• Previous title: ${oldTitle}\n` +
        `• New title: ${newTitle}`
    },
    zh: {
      defaultTitle: "频道",
      title: "TG Ads 中的频道名称已更新",
      body: (handleText, oldTitle, newTitle) =>
        `在定期同步中检测到频道${handleText}的名称变更。\n` +
        `• 原名称：${oldTitle}\n` +
        `• 新名称：${newTitle}`
    },
    hi: {
      defaultTitle: "चैनल",
      title: "TG Ads में चैनल का नाम बदला गया",
      body: (handleText, oldTitle, newTitle) =>
        `नियमित सिंक के दौरान चैनल${handleText} के नाम में बदलाव मिला।\n` +
        `• पिछला नाम: ${oldTitle}\n` +
        `• नया नाम: ${newTitle}`
    },
    es: {
      defaultTitle: "Canal",
      title: "Título del canal actualizado en TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Se detectó un cambio de título en tu canal${handleText} durante la sincronización.\n` +
        `• Título anterior: ${oldTitle}\n` +
        `• Título nuevo: ${newTitle}`
    },
    fr: {
      defaultTitle: "Chaîne",
      title: "Titre de la chaîne mis à jour sur TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Un changement de titre a été détecté pour votre chaîne${handleText} lors de la synchronisation.\n` +
        `• Ancien titre : ${oldTitle}\n` +
        `• Nouveau titre : ${newTitle}`
    },
    bn: {
      defaultTitle: "চ্যানেল",
      title: "TG Ads-এ চ্যানেলের নাম হালনাগাদ হয়েছে",
      body: (handleText, oldTitle, newTitle) =>
        `নিয়মিত সিঙ্কের সময় আপনার চ্যানেল${handleText}-এর নাম পরিবর্তিত হয়েছে।\n` +
        `• আগের নাম: ${oldTitle}\n` +
        `• নতুন নাম: ${newTitle}`
    },
    pt: {
      defaultTitle: "Canal",
      title: "Título do canal atualizado no TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Foi detectada uma alteração no título do canal${handleText} durante a sincronização.\n` +
        `• Título anterior: ${oldTitle}\n` +
        `• Novo título: ${newTitle}`
    },
    id: {
      defaultTitle: "Kanal",
      title: "Nama Kanal Diperbarui di TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Perubahan nama kanal${handleText} terdeteksi saat sinkronisasi berkala.\n` +
        `• Nama lama: ${oldTitle}\n` +
        `• Nama baru: ${newTitle}`
    },
    ur: {
      defaultTitle: "چینل",
      title: "TG Ads میں چینل کا نام اپڈیٹ ہو گیا",
      body: (handleText, oldTitle, newTitle) =>
        `دورانِ ہم آہنگی آپ کے چینل${handleText} کے نام میں تبدیلی دیکھی گئی۔\n` +
        `• پچھلا نام: ${oldTitle}\n` +
        `• نیا نام: ${newTitle}`
    },
    ru: {
      defaultTitle: "Канал",
      title: "Название канала обновлено в TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Во время синхронизации обнаружено изменение названия канала${handleText}.\n` +
        `• Предыдущее название: ${oldTitle}\n` +
        `• Новое название: ${newTitle}`
    },
    de: {
      defaultTitle: "Kanal",
      title: "Kanaltitel in TG Ads aktualisiert",
      body: (handleText, oldTitle, newTitle) =>
        `Bei der Synchronisierung wurde eine Titeländerung für Ihren Kanal${handleText} erkannt.\n` +
        `• Bisheriger Titel: ${oldTitle}\n` +
        `• Neuer Titel: ${newTitle}`
    },
    ja: {
      defaultTitle: "チャンネル",
      title: "TG Ads のチャンネル名が更新されました",
      body: (handleText, oldTitle, newTitle) =>
        `定期同期中にチャンネル${handleText}の名称変更が検出されました。\n` +
        `• 以前の名称: ${oldTitle}\n` +
        `• 新しい名称: ${newTitle}`
    },
    pcm: {
      defaultTitle: "Channel",
      title: "Channel Name Don Change for TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `We see say your channel${handleText} name change during sync.\n` +
        `• Old name: ${oldTitle}\n` +
        `• New name: ${newTitle}`
    },
    mr: {
      defaultTitle: "चॅनेल",
      title: "TG Ads मध्ये चॅनेलचे नाव बदलले",
      body: (handleText, oldTitle, newTitle) =>
        `नियमित सिंक दरम्यान चॅनेल${handleText} चे नाव बदलल्याचे आढळले.\n` +
        `• जुने नाव: ${oldTitle}\n` +
        `• नवीन नाव: ${newTitle}`
    },
    vi: {
      defaultTitle: "Kênh",
      title: "Tên kênh đã cập nhật trên TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Phát hiện thay đổi tên kênh${handleText} trong lần đồng bộ định kỳ.\n` +
        `• Tên cũ: ${oldTitle}\n` +
        `• Tên mới: ${newTitle}`
    },
    te: {
      defaultTitle: "ఛానెల్",
      title: "TG Ads లో ఛానెల్ పేరు నవీకరించబడింది",
      body: (handleText, oldTitle, newTitle) =>
        `క్రమబద్ధమైన సింక్‌లో ఛానెల్${handleText} పేరు మారినట్లు గుర్తించబడింది.\n` +
        `• పాత పేరు: ${oldTitle}\n` +
        `• కొత్త పేరు: ${newTitle}`
    },
    sw: {
      defaultTitle: "Chaneli",
      title: "Jina la Chaneli Limebadilishwa kwenye TG Ads",
      body: (handleText, oldTitle, newTitle) =>
        `Mabadiliko ya jina la chaneli${handleText} yamegunduliwa wakati wa usawazishaji.\n` +
        `• Jina la awali: ${oldTitle}\n` +
        `• Jina jipya: ${newTitle}`
    },
    tr: {
      defaultTitle: "Kanal",
      title: "TG Ads'te Kanal Adı Güncellendi",
      body: (handleText, oldTitle, newTitle) =>
        `Düzenli senkronizasyon sırasında ${handleText} kanalının adının değiştiği algılandı.\n` +
        `• Önceki ad: ${oldTitle}\n` +
        `• Yeni ad: ${newTitle}`
    }
  },

  channel_subscriber_drop: {
    ar: {
      defaultTitle: "القناة",
      title: "تنبيه هبوط حاد في مشتركين القناة",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `رصدت TG Ads هبوطاً ملحوظاً في عدد مشتركين القناة "${channelTitle}"${handleText}.\n` +
        `• العدد السابق: ${previousSubscribers}\n` +
        `• العدد الحالي: ${currentSubscribers}\n` +
        `• التغير: ${delta}`
    },
    en: {
      defaultTitle: "Channel",
      title: "Sharp Subscriber Drop Alert",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads detected a sharp subscriber drop for "${channelTitle}"${handleText}.\n` +
        `• Previous count: ${previousSubscribers}\n` +
        `• Current count: ${currentSubscribers}\n` +
        `• Change: ${delta}`
    },
    zh: {
      defaultTitle: "频道",
      title: "频道订阅数急剧下降提醒",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads 检测到频道“${channelTitle}”${handleText}订阅数大幅下降。\n` +
        `• 原订阅数：${previousSubscribers}\n` +
        `• 当前订阅数：${currentSubscribers}\n` +
        `• 变化：${delta}`
    },
    hi: {
      defaultTitle: "चैनल",
      title: "चैनल सब्सक्राइबर्स में भारी गिरावट की चेतावनी",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads ने "${channelTitle}"${handleText} के सब्सक्राइबर्स में भारी गिरावट देखी है।\n` +
        `• पिछली संख्या: ${previousSubscribers}\n` +
        `• वर्तमान संख्या: ${currentSubscribers}\n` +
        `• बदलाव: ${delta}`
    },
    es: {
      defaultTitle: "Canal",
      title: "Alerta de caída brusca de suscriptores",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads detectó una caída brusca de suscriptores en "${channelTitle}"${handleText}.\n` +
        `• Anterior: ${previousSubscribers}\n` +
        `• Actual: ${currentSubscribers}\n` +
        `• Cambio: ${delta}`
    },
    fr: {
      defaultTitle: "Chaîne",
      title: "Alerte baisse brutale d'abonnés",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads a détecté une baisse importante d'abonnés pour « ${channelTitle} »${handleText}.\n` +
        `• Ancien total : ${previousSubscribers}\n` +
        `• Total actuel : ${currentSubscribers}\n` +
        `• Variation : ${delta}`
    },
    bn: {
      defaultTitle: "চ্যানেল",
      title: "চ্যানেলের সাবস্ক্রাইবার দ্রুত কমার সতর্কতা",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads "${channelTitle}"${handleText} চ্যানেলে সাবস্ক্রাইবার দ্রুত কমতে দেখেছে।\n` +
        `• আগের সংখ্যা: ${previousSubscribers}\n` +
        `• বর্তমান সংখ্যা: ${currentSubscribers}\n` +
        `• পরিবর্তন: ${delta}`
    },
    pt: {
      defaultTitle: "Canal",
      title: "Alerta de queda brusca de inscritos",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `O TG Ads detectou uma queda acentuada de inscritos em "${channelTitle}"${handleText}.\n` +
        `• Anterior: ${previousSubscribers}\n` +
        `• Atual: ${currentSubscribers}\n` +
        `• Variação: ${delta}`
    },
    id: {
      defaultTitle: "Kanal",
      title: "Peringatan Penurunan Tajam Pelanggan",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads mendeteksi penurunan tajam pelanggan pada "${channelTitle}"${handleText}.\n` +
        `• Sebelumnya: ${previousSubscribers}\n` +
        `• Saat ini: ${currentSubscribers}\n` +
        `• Perubahan: ${delta}`
    },
    ur: {
      defaultTitle: "چینل",
      title: "چینل کے سبسکرائبرز میں تیزی سے کمی کا انتباہ",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads نے "${channelTitle}"${handleText} کے سبسکرائبرز میں نمایاں کمی دیکھی ہے۔\n` +
        `• پچھلی تعداد: ${previousSubscribers}\n` +
        `• موجودہ تعداد: ${currentSubscribers}\n` +
        `• تبدیلی: ${delta}`
    },
    ru: {
      defaultTitle: "Канал",
      title: "Предупреждение о резком падении подписчиков",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads зафиксировал резкое падение подписчиков канала «${channelTitle}»${handleText}.\n` +
        `• Было: ${previousSubscribers}\n` +
        `• Стало: ${currentSubscribers}\n` +
        `• Изменение: ${delta}`
    },
    de: {
      defaultTitle: "Kanal",
      title: "Warnung: Starker Abonnentenrückgang",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads hat einen starken Rückgang der Abonnenten für „${channelTitle}“${handleText} erkannt.\n` +
        `• Vorher: ${previousSubscribers}\n` +
        `• Aktuell: ${currentSubscribers}\n` +
        `• Änderung: ${delta}`
    },
    ja: {
      defaultTitle: "チャンネル",
      title: "チャンネル登録者数の急減アラート",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads がチャンネル「${channelTitle}」${handleText}の登録者数急減を検出しました。\n` +
        `• 前回: ${previousSubscribers}\n` +
        `• 現在: ${currentSubscribers}\n` +
        `• 変化: ${delta}`
    },
    pcm: {
      defaultTitle: "Channel",
      title: "Subscribers Drop Sharp Sharp Alert",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads notice say subscribers drop well well for "${channelTitle}"${handleText}.\n` +
        `• Before: ${previousSubscribers}\n` +
        `• Now: ${currentSubscribers}\n` +
        `• Change: ${delta}`
    },
    mr: {
      defaultTitle: "चॅनेल",
      title: "चॅनेल सबस्क्रायबर्समध्ये मोठी घट इशारा",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads ला "${channelTitle}"${handleText} च्या सबस्क्रायबर्समध्ये मोठी घट आढळली.\n` +
        `• आधीची संख्या: ${previousSubscribers}\n` +
        `• सद्य संख्या: ${currentSubscribers}\n` +
        `• बदल: ${delta}`
    },
    vi: {
      defaultTitle: "Kênh",
      title: "Cảnh báo sụt giảm mạnh người đăng ký",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads phát hiện lượng người đăng ký của "${channelTitle}"${handleText} giảm mạnh.\n` +
        `• Trước đó: ${previousSubscribers}\n` +
        `• Hiện tại: ${currentSubscribers}\n` +
        `• Thay đổi: ${delta}`
    },
    te: {
      defaultTitle: "ఛానెల్",
      title: "ఛానెల్ సబ్‌స్క్రైబర్ల భారీ తగ్గుదల హెచ్చరిక",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads "${channelTitle}"${handleText} సబ్‌స్క్రైబర్లలో భారీ తగ్గుదలను గుర్తించింది.\n` +
        `• ముந்தைய సంఖ్య: ${previousSubscribers}\n` +
        `• ప్రస్తుత సంఖ్య: ${currentSubscribers}\n` +
        `• మార్పు: ${delta}`
    },
    sw: {
      defaultTitle: "Chaneli",
      title: "Tahadhari ya Kupungua Ghafla kwa Wanachama",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads imegundua kupungua kwa kasi kwa wanachama wa "${channelTitle}"${handleText}.\n` +
        `• Idadi ya awali: ${previousSubscribers}\n` +
        `• Idadi ya sasa: ${currentSubscribers}\n` +
        `• Mabadiliko: ${delta}`
    },
    tr: {
      defaultTitle: "Kanal",
      title: "Kanal Abone Sayısında Sert Düşüş Uyarısı",
      body: (channelTitle, handleText, previousSubscribers, currentSubscribers, delta) =>
        `TG Ads, "${channelTitle}"${handleText} kanalında sert abone düşüşü tespit etti.\n` +
        `• Önceki sayı: ${previousSubscribers}\n` +
        `• Güncel sayı: ${currentSubscribers}\n` +
        `• Değişim: ${delta}`
    }
  },

  channel_admin_lost: {
    ar: {
      defaultTitle: "القناة",
      title: "فقدان صلاحية الأدمن في TG Ads",
      pausedPrefix: "الحملات النشطة الموقوفة مؤقتاً",
      body: (channelTitle, handleText, pausedLine) =>
        `فقد البوت صلاحية الإشراف أو النشر في القناة "${channelTitle}"${handleText}.\n` +
        `• تم إيقاف استقبال الحملات مؤقتاً على هذه القناة لحماية المعلنين.\n` +
        pausedLine +
        `أعد منح صلاحيات الأدمن للبوت لاستئناف التشغيل.`
    },
    en: {
      defaultTitle: "Channel",
      title: "Channel Admin Access Lost in TG Ads",
      pausedPrefix: "Temporarily paused campaigns",
      body: (channelTitle, handleText, pausedLine) =>
        `The bot lost admin or posting permissions in "${channelTitle}"${handleText}.\n` +
        `• New campaign delivery has been paused on this channel.\n` +
        pausedLine +
        `Restore bot admin permissions to resume.`
    },
    zh: {
      defaultTitle: "频道",
      title: "TG Ads 失去频道管理员权限",
      pausedPrefix: "已暂停的活动 campaigns",
      body: (channelTitle, handleText, pausedLine) =>
        `机器人在频道“${channelTitle}”${handleText}中失去了管理员或发帖权限。\n` +
        `• 该频道的新广告投放已暂停。\n` +
        pausedLine +
        `请重新授予机器人管理员权限以恢复运行。`
    },
    hi: {
      defaultTitle: "चैनल",
      title: "TG Ads में चैनल एडमिन एक्सेस समाप्त",
      pausedPrefix: "अस्थायी रूप से रुके अभियान",
      body: (channelTitle, handleText, pausedLine) =>
        `"${channelTitle}"${handleText} में बॉट की एडमिन या पोस्टिंग अनुमति समाप्त हो गई है।\n` +
        `• इस चैनल पर नए अभियान रोक दिए गए हैं।\n` +
        pausedLine +
        `दोबारा शुरू करने के लिए बॉट को एडमिन अनुमति दें।`
    },
    es: {
      defaultTitle: "Canal",
      title: "Acceso de administrador perdido en TG Ads",
      pausedPrefix: "Campañas pausadas temporalmente",
      body: (channelTitle, handleText, pausedLine) =>
        `El bot perdió permisos de administración o publicación en "${channelTitle}"${handleText}.\n` +
        `• Se pausó la entrega de nuevas campañas en este canal.\n` +
        pausedLine +
        `Restaura los permisos de administrador para reanudar.`
    },
    fr: {
      defaultTitle: "Chaîne",
      title: "Accès administrateur perdu sur TG Ads",
      pausedPrefix: "Campagnes mises en pause",
      body: (channelTitle, handleText, pausedLine) =>
        `Le bot a perdu les droits d'administration ou de publication sur « ${channelTitle} »${handleText}.\n` +
        `• La diffusion des nouvelles campagnes est suspendue sur cette chaîne.\n` +
        pausedLine +
        `Restaurez les droits administrateur pour reprendre.`
    },
    bn: {
      defaultTitle: "চ্যানেল",
      title: "TG Ads-এ চ্যানেল অ্যাডমিন অ্যাক্সেস হারিয়েছে",
      pausedPrefix: "সাময়িকভাবে স্থগিত ক্যাম্পেইন",
      body: (channelTitle, handleText, pausedLine) =>
        `"${channelTitle}"${handleText} চ্যানেলে বটের অ্যাডমিন বা পোস্ট করার অনুমতি হারিয়েছে।\n` +
        `• এই চ্যানেলে নতুন ক্যাম্পেইন পাঠানো সাময়িকভাবে বন্ধ আছে।\n` +
        pausedLine +
        `পুনরায় চালু করতে বটকে অ্যাডমিন অনুমতি দিন।`
    },
    pt: {
      defaultTitle: "Canal",
      title: "Acesso de admin perdido no TG Ads",
      pausedPrefix: "Campanhas pausadas temporariamente",
      body: (channelTitle, handleText, pausedLine) =>
        `O bot perdeu permissões de admin ou postagem em "${channelTitle}"${handleText}.\n` +
        `• A entrega de novas campanhas foi pausada neste canal.\n` +
        pausedLine +
        `Restaure as permissões de admin para retomar.`
    },
    id: {
      defaultTitle: "Kanal",
      title: "Akses Admin Kanal Hilang di TG Ads",
      pausedPrefix: "Kampanye yang dijeda sementara",
      body: (channelTitle, handleText, pausedLine) =>
        `Bot kehilangan izin admin atau posting di "${channelTitle}"${handleText}.\n` +
        `• Pengiriman kampanye baru dijeda di kanal ini.\n` +
        pausedLine +
        `Pulihkan izin admin bot untuk melanjutkan.`
    },
    ur: {
      defaultTitle: "چینل",
      title: "TG Ads میں چینل ایڈمن رسائی ختم ہو گئی",
      pausedPrefix: "عارضی طور پر رکی ہوئی مہمات",
      body: (channelTitle, handleText, pausedLine) =>
        `"${channelTitle}"${handleText} میں بوٹ کے ایڈمن یا پوسٹنگ حقوق ختم ہو گئے ہیں۔\n` +
        `• اس چینل پر نئی مہمات عارضی طور پر روک دی گئی ہیں۔\n` +
        pausedLine +
        `دوبارہ شروع کرنے کے لیے بوٹ کو ایڈمن حقوق دیں۔`
    },
    ru: {
      defaultTitle: "Канал",
      title: "Потерян доступ администратора в TG Ads",
      pausedPrefix: "Временно приостановлено кампаний",
      body: (channelTitle, handleText, pausedLine) =>
        `Бот потерял права администратора или публикации в «${channelTitle}»${handleText}.\n` +
        `• Доставка новых кампаний в этом канале приостановлена.\n` +
        pausedLine +
        `Верните права администратора боту для возобновления.`
    },
    de: {
      defaultTitle: "Kanal",
      title: "Admin-Zugriff in TG Ads verloren",
      pausedPrefix: "Vorübergehend pausierte Kampagnen",
      body: (channelTitle, handleText, pausedLine) =>
        `Der Bot hat Admin- oder Schreibrechte in „${channelTitle}“${handleText} verloren.\n` +
        `• Neue Kampagnen wurden auf diesem Kanal pausiert.\n` +
        pausedLine +
        `Stellen Sie die Admin-Rechte wieder her, um fortzufahren.`
    },
    ja: {
      defaultTitle: "チャンネル",
      title: "TG Ads の管理者権限が失われました",
      pausedPrefix: "一時停止中のキャンペーン",
      body: (channelTitle, handleText, pausedLine) =>
        `「${channelTitle}」${handleText}でのボットの管理者または投稿権限が失われました。\n` +
        `• このチャンネルへの新規配信は一時停止されています。\n` +
        pausedLine +
        `再開するにはボットの管理者権限を復元してください。`
    },
    pcm: {
      defaultTitle: "Channel",
      title: "Bot Don Lose Admin Power for TG Ads",
      pausedPrefix: "Campaigns wey pause small",
      body: (channelTitle, handleText, pausedLine) =>
        `Bot no get admin or post power again for "${channelTitle}"${handleText}.\n` +
        `• We don pause new ads for this channel.\n` +
        pausedLine +
        `Give bot admin power back make e continue.`
    },
    mr: {
      defaultTitle: "चॅनेल",
      title: "TG Ads मध्ये चॅनेल अ‍ॅडमिन प्रवेश गेला",
      pausedPrefix: "तात्पुरत्या थांबवलेल्या मोहिमा",
      body: (channelTitle, handleText, pausedLine) =>
        `"${channelTitle}"${handleText} मध्ये बॉटचे अ‍ॅडमिन किंवा पोस्टिंग अधिकार गेले आहेत.\n` +
        `• या चॅनेलवर नवीन मोहिमा तात्पुरत्या थांबवल्या आहेत.\n` +
        pausedLine +
        `पुन्हा सुरू करण्यासाठी बॉटला अ‍ॅडमिन अधिकार द्या.`
    },
    vi: {
      defaultTitle: "Kênh",
      title: "Mất quyền quản trị kênh trên TG Ads",
      pausedPrefix: "Chiến dịch tạm dừng",
      body: (channelTitle, handleText, pausedLine) =>
        `Bot đã mất quyền quản trị hoặc đăng bài tại "${channelTitle}"${handleText}.\n` +
        `• Việc gửi chiến dịch mới trên kênh này đã tạm dừng.\n` +
        pausedLine +
        `Khôi phục quyền quản trị cho bot để tiếp tục.`
    },
    te: {
      defaultTitle: "ఛానెల్",
      title: "TG Ads లో ఛానెల్ అడ్మిన్ యాక్సెస్ పోయింది",
      pausedPrefix: "తాత్కాలికంగా నిలిపివేసిన ప్రచారాలు",
      body: (channelTitle, handleText, pausedLine) =>
        `"${channelTitle}"${handleText} లో బాట్ అడ్మిన్ లేదా పోస్టింగ్ అనుమతులు పోయాయి.\n` +
        `• ఈ ఛానెల్‌లో కొత్త ప్రచారాలు తాత్కాలికంగా నిలిపివేయబడ్డాయి.\n` +
        pausedLine +
        `తిరిగి ప్రారంభించడానికి బాట్‌కు అడ్మిన్ అనుమతులు ఇవ్వండి.`
    },
    sw: {
      defaultTitle: "Chaneli",
      title: "Mamlaka ya Usimamizi Imepotea kwenye TG Ads",
      pausedPrefix: "Kampeni zilizositishwa muda",
      body: (channelTitle, handleText, pausedLine) =>
        `Boti imepoteza ruhusa ya usimamizi au kuchapisha kwenye "${channelTitle}"${handleText}.\n` +
        `• Uwasilishaji wa kampeni mpya umesitishwa kwenye chaneli hii.\n` +
        pausedLine +
        `Rejesha ruhusa ya admin kwa boti ili kuendelea.`
    },
    tr: {
      defaultTitle: "Kanal",
      title: "TG Ads'te Kanal Yönetici Erişimi Kaybedildi",
      pausedPrefix: "Geçici olarak duraklatılan kampanyalar",
      body: (channelTitle, handleText, pausedLine) =>
        `Bot, "${channelTitle}"${handleText} kanalında yönetici veya paylaşım yetkisini kaybetti.\n` +
        `• Bu kanalda yeni kampanya teslimi duraklatıldı.\n` +
        pausedLine +
        `Devam etmek için bota yönetici yetkisini geri verin.`
    }
  },

  channel_archive_blocked: {
    ar: {
      defaultTitle: "القناة",
      title: "تعذر أرشفة القناة لارتباطها بحملات أو أرباح",
      activePrefix: "الحملات النشطة أو المجدولة المرتبطة",
      pendingPrefix: "الأرباح المعلّقة قيد التسوية",
      body: (channelTitle, activeLine, pendingLine) =>
        `لا يمكن أرشفة القناة "${channelTitle}" في TG Ads حالياً.\n` +
        activeLine +
        pendingLine +
        `أكمل أو أوقف الحملات المرتبطة أولاً ثم أعد المحاولة.`
    },
    en: {
      defaultTitle: "Channel",
      title: "Channel Archive Blocked",
      activePrefix: "Active or scheduled campaigns",
      pendingPrefix: "Pending earnings under settlement",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" cannot be archived in TG Ads right now.\n` +
        activeLine +
        pendingLine +
        `Complete or pause linked campaigns first, then retry.`
    },
    zh: {
      defaultTitle: "频道",
      title: "无法归档频道",
      activePrefix: "关联的进行中或已排期广告",
      pendingPrefix: "待结算收益",
      body: (channelTitle, activeLine, pendingLine) =>
        `当前无法在 TG Ads 中归档频道“${channelTitle}”。\n` +
        activeLine +
        pendingLine +
        `请先完成或暂停关联广告后再试。`
    },
    hi: {
      defaultTitle: "चैनल",
      title: "चैनल आर्काइव नहीं हो सका",
      activePrefix: "सक्रिय या शेड्यूल अभियान",
      pendingPrefix: "निपटान के अधीन लंबित आय",
      body: (channelTitle, activeLine, pendingLine) =>
        `TG Ads में "${channelTitle}" को अभी आर्काइव नहीं किया जा सकता।\n` +
        activeLine +
        pendingLine +
        `पहले जुड़े अभियान पूरे करें या रोकें, फिर पुनः प्रयास करें।`
    },
    es: {
      defaultTitle: "Canal",
      title: "Archivo de canal bloqueado",
      activePrefix: "Campañas activas o programadas",
      pendingPrefix: "Ganancias pendientes de liquidación",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" no se puede archivar en TG Ads en este momento.\n` +
        activeLine +
        pendingLine +
        `Completa o pausa las campañas vinculadas e inténtalo de nuevo.`
    },
    fr: {
      defaultTitle: "Chaîne",
      title: "Archivage de la chaîne bloqué",
      activePrefix: "Campagnes actives ou planifiées",
      pendingPrefix: "Revenus en attente de règlement",
      body: (channelTitle, activeLine, pendingLine) =>
        `« ${channelTitle} » ne peut pas être archivée sur TG Ads pour le moment.\n` +
        activeLine +
        pendingLine +
        `Terminez ou mettez en pause les campagnes liées, puis réessayez.`
    },
    bn: {
      defaultTitle: "চ্যানেল",
      title: "চ্যানেল আর্কাইভ করা যাচ্ছে না",
      activePrefix: "সক্রিয় বা নির্ধারিত ক্যাম্পেইন",
      pendingPrefix: "নিষ্পত্তির অপেক্ষায় থাকা আয়",
      body: (channelTitle, activeLine, pendingLine) =>
        `TG Ads-এ "${channelTitle}" এখন আর্কাইভ করা যাবে না।\n` +
        activeLine +
        pendingLine +
        `আগে যুক্ত ক্যাম্পেইন শেষ বা বিরতি দিন, তারপর আবার চেষ্টা করুন।`
    },
    pt: {
      defaultTitle: "Canal",
      title: "Arquivamento do canal bloqueado",
      activePrefix: "Campanhas ativas ou agendadas",
      pendingPrefix: "Ganhos pendentes de liquidação",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" não pode ser arquivado no TG Ads agora.\n` +
        activeLine +
        pendingLine +
        `Conclua ou pause as campanhas vinculadas e tente novamente.`
    },
    id: {
      defaultTitle: "Kanal",
      title: "Pengarsipan Kanal Diblokir",
      activePrefix: "Kampanye aktif atau terjadwal",
      pendingPrefix: "Pendapatan tertunda dalam penyelesaian",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" belum dapat diarsipkan di TG Ads saat ini.\n` +
        activeLine +
        pendingLine +
        `Selesaikan atau jeda kampanye terkait terlebih dahulu, lalu coba lagi.`
    },
    ur: {
      defaultTitle: "چینل",
      title: "چینل محفوظ کرنا بلاک ہے",
      activePrefix: "فعال یا طے شدہ مہمات",
      pendingPrefix: "تصفیے کے زیرِ التواء آمدنی",
      body: (channelTitle, activeLine, pendingLine) =>
        `TG Ads میں "${channelTitle}" کو فی الحال محفوظ نہیں کیا جا سکتا۔\n` +
        activeLine +
        pendingLine +
        `پہلے منسلک مہمات مکمل یا روکیں، پھر دوبارہ کوشش کریں۔`
    },
    ru: {
      defaultTitle: "Канал",
      title: "Архивация канала заблокирована",
      activePrefix: "Активные или запланированные кампании",
      pendingPrefix: "Ожидающие расчёта выплаты",
      body: (channelTitle, activeLine, pendingLine) =>
        `Канал «${channelTitle}» сейчас нельзя заархивировать в TG Ads.\n` +
        activeLine +
        pendingLine +
        `Сначала завершите или приостановите связанные кампании и повторите.`
    },
    de: {
      defaultTitle: "Kanal",
      title: "Kanalarchivierung blockiert",
      activePrefix: "Aktive oder geplante Kampagnen",
      pendingPrefix: "Ausstehende Einnahmen in Abrechnung",
      body: (channelTitle, activeLine, pendingLine) =>
        `„${channelTitle}“ kann in TG Ads derzeit nicht archiviert werden.\n` +
        activeLine +
        pendingLine +
        `Schließen oder pausieren Sie verknüpfte Kampagnen und versuchen Sie es erneut.`
    },
    ja: {
      defaultTitle: "チャンネル",
      title: "チャンネルのアーカイブがブロックされました",
      activePrefix: "有効または予約済みのキャンペーン",
      pendingPrefix: "精算待ちの収益",
      body: (channelTitle, activeLine, pendingLine) =>
        `現在 TG Ads で「${channelTitle}」をアーカイブできません。\n` +
        activeLine +
        pendingLine +
        `関連キャンペーンを完了または一時停止してから再試行してください。`
    },
    pcm: {
      defaultTitle: "Channel",
      title: "We No Fit Archive This Channel Now",
      activePrefix: "Ads wey dey run or schedule",
      pendingPrefix: "Money wey never settle",
      body: (channelTitle, activeLine, pendingLine) =>
        `We no fit archive "${channelTitle}" for TG Ads right now.\n` +
        activeLine +
        pendingLine +
        `Finish or pause the ads wey attach to am first, then try again.`
    },
    mr: {
      defaultTitle: "चॅनेल",
      title: "चॅनेल आर्काइव्ह अवरोधित",
      activePrefix: "सक्रिय किंवा नियोजित मोहिमा",
      pendingPrefix: "सेटलमेंटमधील प्रलंबित कमाई",
      body: (channelTitle, activeLine, pendingLine) =>
        `TG Ads मध्ये "${channelTitle}" आता आर्काइव्ह करता येणार नाही.\n` +
        activeLine +
        pendingLine +
        `आधी संबंधित मोहिमा पूर्ण करा किंवा थांबवा, मग पुन्हा प्रयत्न करा.`
    },
    vi: {
      defaultTitle: "Kênh",
      title: "Không thể lưu trữ kênh",
      activePrefix: "Chiến dịch đang chạy hoặc đã lên lịch",
      pendingPrefix: "Doanh thu đang chờ quyết toán",
      body: (channelTitle, activeLine, pendingLine) =>
        `Hiện không thể lưu trữ "${channelTitle}" trên TG Ads.\n` +
        activeLine +
        pendingLine +
        `Hãy hoàn tất hoặc tạm dừng các chiến dịch liên quan rồi thử lại.`
    },
    te: {
      defaultTitle: "ఛానెల్",
      title: "ఛానెల్ ఆర్కైవ్ నిరోధించబడింది",
      activePrefix: "క్రియాశీల లేదా షెడ్యూల్ చేసిన ప్రచారాలు",
      pendingPrefix: "సెటిల్‌మెంట్‌లో ఉన్న పెండింగ్ ఆదాయం",
      body: (channelTitle, activeLine, pendingLine) =>
        `TG Ads లో "${channelTitle}" ను ప్రస్తుతం ఆర్కైవ్ చేయడం సాధ్యం కాదు.\n` +
        activeLine +
        pendingLine +
        `ముందుగా అనుసంధానమైన ప్రచారాలను పూర్తి చేయండి లేదా ఆపివేయండి.`
    },
    sw: {
      defaultTitle: "Chaneli",
      title: "Kuhifadhi Chaneli Kumefungwa",
      activePrefix: "Kampeni zinazoendelea au zilizoratibiwa",
      pendingPrefix: "Mapato yanayosubiri malipo",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" haiwezi kuhifadhiwa kwenye TG Ads kwa sasa.\n` +
        activeLine +
        pendingLine +
        `Maliza au sitisha kampeni zinazohusiana kwanza, kisha jaribu tena.`
    },
    tr: {
      defaultTitle: "Kanal",
      title: "Kanal Arşivleme Engellendi",
      activePrefix: "Aktif veya planlanmış kampanyalar",
      pendingPrefix: "Uzlaşma bekleyen kazançlar",
      body: (channelTitle, activeLine, pendingLine) =>
        `"${channelTitle}" şu anda TG Ads'te arşivlenemez.\n` +
        activeLine +
        pendingLine +
        `Önce bağlı kampanyaları tamamlayın veya duraklatın, ardından tekrar deneyin.`
    }
  }
});

function getMessageBundle(bucketKey, lang) {
  const bucket = NOTIFICATION_MESSAGES[bucketKey] || {};
  return bucket[lang] || bucket.en || bucket.ar;
}

function generateNotifId() {
  return `ntf_${crypto.randomBytes(6).toString("hex")}`;
}

function normalizeLanguage(rawLang, fallback = "en") {
  const normalizedFallback = SUPPORTED_LANG_SET.has(String(fallback || "").trim().toLowerCase())
    ? String(fallback).trim().toLowerCase()
    : "en";
  const clean = String(rawLang ?? "").trim().toLowerCase().split("-")[0];
  if (!clean) return normalizedFallback;
  return SUPPORTED_LANG_SET.has(clean) ? clean : normalizedFallback;
}

function formatUsd(val) {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(2) : "0.00";
}

function formatPct(val) {
  const num = Number(val);
  return Number.isFinite(num) ? String(num) : "0";
}

function formatSignedDelta(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "0";
  return num > 0 ? `+${num}` : String(num);
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizePhotoUrl(rawUrl) {
  const str = String(rawUrl ?? "").trim();
  if (!str) return "";
  try {
    const parsed = new URL(str);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function getTelegramTargetCooldownRemainingMs(targetStr) {
  const key = String(targetStr ?? "").trim();
  if (!key) return 0;
  const now = Date.now();
  const expiresAt = telegramTargetCooldowns.get(key);
  if (!expiresAt || expiresAt <= now) {
    telegramTargetCooldowns.delete(key);
    return 0;
  }
  return expiresAt - now;
}

function recordTelegramTargetCooldownFromError(targetStr, err) {
  const key = String(targetStr ?? "").trim();
  if (!key) return;
  const code = err?.code ?? err?.statusCode ?? err?.response?.error_code;
  const msg = String(err?.message || err?.description || "");
  const isRateLimit = code === 429 || /429|too many requests|retry after/i.test(msg);
  if (!isRateLimit) return;

  const rawRetryAfter = Number(
    err?.retryAfter ?? err?.retry_after ?? err?.parameters?.retry_after
  );
  const match = msg.match(/retry after (\d+)/i);
  const parsedSec =
    Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? rawRetryAfter
      : match && match[1]
        ? Number(match[1])
        : Number(TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2);

  const maxSec = Number(TG_RATE_LIMIT_CONFIG.maxRetryAfterSeconds || 60);
  const minSec = Number(TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2);
  const clampedSec = Math.min(maxSec, Math.max(minSec, parsedSec));
  telegramTargetCooldowns.set(key, Date.now() + clampedSec * 1000);
}

function shouldSkipDuplicateDelivery(targetStr, dedupeKeyPart) {
  const now = Date.now();
  for (const [key, expiresAt] of recentDeliveries.entries()) {
    if (expiresAt <= now) {
      recentDeliveries.delete(key);
    }
  }
  const key = `${targetStr}:${String(dedupeKeyPart ?? "").slice(0, 160)}`;
  const existing = recentDeliveries.get(key);
  if (existing && existing > now) {
    return true;
  }
  recentDeliveries.set(key, now + DELIVERED_DEDUPE_TTL_MS);
  if (recentDeliveries.size > 2000) {
    const oldestKey = recentDeliveries.keys().next().value;
    if (oldestKey) recentDeliveries.delete(oldestKey);
  }
  return false;
}

async function resolveUserLanguage(userId, explicitLang = null) {
  if (explicitLang) {
    return normalizeLanguage(explicitLang, "en");
  }
  const uid = String(userId ?? "").trim();
  if (!uid || uid === "ADMIN" || !/^\d+$/.test(uid)) {
    return "en";
  }
  try {
    const res = await query(
      `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
      [uid]
    );
    return normalizeLanguage(res.rows?.[0]?.language_code, "en");
  } catch {
    return "en";
  }
}

async function deliverTelegramMessage(
  targetStr,
  title,
  message,
  replyMarkup = null,
  linkPreviewOptions = null,
  customDelivery = null
) {
  if (!BOT_TOKEN || !targetStr || targetStr === "ADMIN" || !/^\d+$/.test(targetStr)) {
    return;
  }

  if (getTelegramTargetCooldownRemainingMs(targetStr) > 0) {
    return;
  }

  const rawCustomCaptionHtml =
    customDelivery && typeof customDelivery.captionHtml === "string"
      ? customDelivery.captionHtml
      : "";
  const hasCustomCaptionHtml = rawCustomCaptionHtml.trim().length > 0;
  const photoUrl = normalizePhotoUrl(customDelivery?.photoUrl);

  const dedupeKeyPart = hasCustomCaptionHtml
    ? `${photoUrl}|${rawCustomCaptionHtml}`
    : `${title}:${message}`;

  if (shouldSkipDuplicateDelivery(targetStr, dedupeKeyPart)) {
    return;
  }

  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const fallbackText = `<b>${safeTitle}</b>\n\n${safeMessage}`;
  const contentText = hasCustomCaptionHtml ? rawCustomCaptionHtml : fallbackText;

  const previewOpts =
    linkPreviewOptions && typeof linkPreviewOptions === "object"
      ? { is_disabled: false, show_above_text: true, ...linkPreviewOptions }
      : { is_disabled: false, show_above_text: true };

  try {
    if (photoUrl) {
      if (typeof telegramApi === "function") {
        await telegramApi("sendPhoto", {
          chat_id: targetStr,
          photo: photoUrl,
          caption: contentText,
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      } else if (bot && typeof bot.sendPhoto === "function") {
        await bot.sendPhoto(targetStr, photoUrl, {
          caption: contentText,
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
      return;
    }

    if (typeof telegramApi === "function") {
      await telegramApi("sendMessage", {
        chat_id: targetStr,
        text: contentText,
        parse_mode: "HTML",
        link_preview_options: previewOpts,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    } else if (bot) {
      await bot.sendMessage(targetStr, contentText, {
        parse_mode: "HTML",
        link_preview_options: previewOpts,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } catch (err) {
    recordTelegramTargetCooldownFromError(targetStr, err);
    // Ignore direct delivery errors (blocked bot, unstarted chat, or transient API limits)
  }
}

function scheduleNonBlockingDelivery(taskFn) {
  queueMicrotask(() => {
    Promise.resolve()
      .then(taskFn)
      .catch((err) => {
        console.error("[TG Ads Notification Delivery Error]:", err?.message || err);
      });
  });
}

async function deliverInBatches(targets, title, message) {
  for (let i = 0; i < targets.length; i += NOTIFICATION_BATCH_SIZE) {
    const chunk = targets.slice(i, i + NOTIFICATION_BATCH_SIZE);
    await Promise.allSettled(
      chunk.map((targetId) => deliverTelegramMessage(targetId, title, message))
    );
    if (i + NOTIFICATION_BATCH_SIZE < targets.length && NOTIFICATION_BATCH_DELAY_MS > 0) {
      await sleep(NOTIFICATION_BATCH_DELAY_MS);
    }
  }
}

async function insertNotificationRecord({
  userId,
  targetTelegramId,
  title,
  message,
  type,
  extraPayload = null
}) {
  const id = generateNotifId();
  const payload = {
    id,
    platform: "TG Ads",
    userId,
    targetTelegramId,
    title,
    message,
    type,
    read: false,
    createdAt: Date.now(),
    ...(extraPayload && typeof extraPayload === "object" ? extraPayload : {})
  };

  await query(
    `INSERT INTO ${Tables.NOTIFICATIONS} (id, user_id, target_telegram_id, title, message, type, read, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7::jsonb, NOW())`,
    [id, userId, targetTelegramId, title, message, type, JSON.stringify(payload)]
  );
  return id;
}

export async function sendSystemNotification(
  userId,
  title,
  message,
  type = NOTIFICATION_TYPES.INFO,
  options = {}
) {
  if (!userId) return;
  try {
    const targetStr = String(userId).trim();
    if (!targetStr) return;

    await insertNotificationRecord({
      userId: targetStr,
      targetTelegramId: targetStr,
      title,
      message,
      type,
      extraPayload: options?.extraPayload || null
    });

    if (options?.skipTelegramChat || PUBLISHER_CHAT_SUPPRESSED_TYPES.has(type)) {
      return;
    }

    const replyMarkup = options?.replyMarkup || null;
    const linkPreviewOptions = options?.linkPreviewOptions || null;
    const customDelivery = options?.customDelivery || null;
    scheduleNonBlockingDelivery(() =>
      deliverTelegramMessage(
        targetStr,
        title,
        message,
        replyMarkup,
        linkPreviewOptions,
        customDelivery
      )
    );
  } catch (err) {
    console.error("[TG Ads sendSystemNotification Error]:", err?.message || err);
  }
}

export async function notifyChannelApprovedReferral(details = {}) {
  const ownerId = String(
    details?.ownerId || details?.owner_id || details?.userId || ""
  ).trim();
  if (!ownerId) return;

  try {
    const lang = normalizeLanguage(details?.language ?? details?.lang, "en");
    const bundle = getMessageBundle("channel_approved_referral_notice", lang);
    const channelTitle = String(
      details?.channelTitle || details?.channel_title || details?.title || bundle.defaultTitle
    ).trim();
    const referralUrl = String(
      details?.referralUrl || details?.referral_url || WEBAPP_URL || ""
    ).trim();

    const title = bundle.title;
    const message = bundle.body(channelTitle, referralUrl);
    const replyMarkup = referralUrl
      ? {
          inline_keyboard: [[{ text: referralUrl, url: referralUrl }]]
        }
      : null;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_APPROVED,
      {
        extraPayload: {
          translationKey: "channel_approved_referral_notice",
          language: lang,
          channelId: details?.channelId || null,
          chatId: details?.chatId || null,
          referralUrl: referralUrl || null,
          referralCommissionPct: 10
        },
        replyMarkup,
        linkPreviewOptions: referralUrl
          ? { is_disabled: true, show_above_text: false }
          : { is_disabled: true, show_above_text: false }
      }
    );
  } catch (err) {
    console.error("[TG Ads notifyChannelApprovedReferral Error]:", err?.message || err);
  }
}

export function buildQuickAdNotificationPreview(details = {}) {
  const lang = normalizeLanguage(details.lang, "en");
  const targetUrl = String(details.targetUrl || details.buttonUrl || WEBAPP_URL || "").trim();
  const ctaKey = String(details.ctaKey || "open_app").trim();
  const customCtaLabel = sanitizeCustomCtaLabel(
    details.customCtaLabel ?? details.custom_cta_label ?? details.ctaLabel ?? ""
  );
  const preview = details.preview || {
    title: details.campaignTitle || details.title || "",
    description: details.description || details.adText || "",
    photoUrl: details.photoUrl || details.imageUrl || ""
  };

  const photoUrl = normalizePhotoUrl(
    details.photoUrl || details.imageUrl || preview?.photoUrl || preview?.imageUrl || ""
  );

  const captionHtml = formatQuickAdCaption({
    targetUrl,
    ctaKey,
    customCtaLabel,
    preview,
    lang
  });
  const buttons = buildQuickAdInlineButtons(
    {
      targetUrl,
      ctaKey,
      customCtaLabel,
      ctaLabel: customCtaLabel
    },
    lang
  );

  const linkPreviewOptions = targetUrl
    ? {
        is_disabled: Boolean(photoUrl),
        url: targetUrl,
        prefer_small_media: false,
        show_above_text: true
      }
    : { is_disabled: Boolean(photoUrl), show_above_text: true };

  return {
    photoUrl,
    captionHtml,
    replyMarkup: buttons.length > 0 ? { inline_keyboard: buttons } : null,
    linkPreviewOptions
  };
}

export async function notifyQuickAdCreated(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const bundle = getMessageBundle("quick_ad_created", lang);
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || bundle.defaultTitle
    ).trim();
    const budgetFormatted = formatUsd(details.budgetUsd ?? details.budget ?? 0);
    const targetUrl = String(details.targetUrl || details.buttonUrl || "").trim() || bundle.defaultUrl;
    const previewData = buildQuickAdNotificationPreview({ ...details, lang });

    const title = bundle.title;
    const message = bundle.body(campaignTitle, budgetFormatted, targetUrl);

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.QUICK_AD_CREATED,
      {
        extraPayload: {
          adFormat: "quick_ad",
          campaignId: details.campaignId || null,
          photoUrl: previewData.photoUrl || null,
          previewCaptionHtml: previewData.captionHtml
        },
        replyMarkup: previewData.replyMarkup,
        linkPreviewOptions: previewData.linkPreviewOptions,
        customDelivery: {
          captionHtml: previewData.captionHtml,
          photoUrl: previewData.photoUrl
        }
      }
    );
  } catch (err) {
    console.error("[TG Ads notifyQuickAdCreated Error]:", err?.message || err);
  }
}

export async function notifyQuickAdPublished(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const bundle = getMessageBundle("quick_ad_published", lang);
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || bundle.defaultTitle
    ).trim();
    const channelTitle = String(details.channelTitle || bundle.defaultChannel).trim();
    const previewData = buildQuickAdNotificationPreview({ ...details, lang });

    const title = bundle.title;
    const message = bundle.body(campaignTitle, channelTitle);

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.QUICK_AD_PUBLISHED,
      {
        extraPayload: {
          adFormat: "quick_ad",
          campaignId: details.campaignId || null,
          channelId: details.channelId || null,
          photoUrl: previewData.photoUrl || null,
          previewCaptionHtml: previewData.captionHtml
        },
        replyMarkup: previewData.replyMarkup,
        linkPreviewOptions: previewData.linkPreviewOptions,
        customDelivery: {
          captionHtml: previewData.captionHtml,
          photoUrl: previewData.photoUrl
        }
      }
    );
  } catch (err) {
    console.error("[TG Ads notifyQuickAdPublished Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimable(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const bundle = getMessageBundle("budget_reward_claimable", lang);
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || bundle.defaultTitle
    ).trim();
    const budgetFormatted = formatUsd(details.budgetUsd ?? details.budget ?? 0);
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);

    const title = bundle.title;
    const message = bundle.body(campaignTitle, budgetFormatted, pctFormatted, rewardFormatted);

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.BUDGET_REWARD_CLAIMABLE
    );
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimable Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimed(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const bundle = getMessageBundle("budget_reward_claimed", lang);
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || bundle.defaultTitle
    ).trim();
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);
    const balanceFormatted = formatUsd(details.newBalanceUsd ?? details.balanceUsd ?? 0);

    const title = bundle.title;
    const message = bundle.body(pctFormatted, campaignTitle, rewardFormatted, balanceFormatted);

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.BUDGET_REWARD_CLAIMED
    );
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimed Error]:", err?.message || err);
  }
}

export async function notifyChannelTitleChanged(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const bundle = getMessageBundle("channel_title_changed", lang);
    const oldTitle = String(
      details.oldTitle || details.previousTitle || bundle.defaultTitle
    ).trim();
    const newTitle = String(details.newTitle || details.title || oldTitle).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";

    const title = bundle.title;
    const message = bundle.body(handleText, oldTitle, newTitle);

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_TITLE_CHANGED
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Title Changed",
        `Channel${handleText} changed title from "${oldTitle}" to "${newTitle}" (Owner: ${ownerId}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelTitleChanged Error]:", err?.message || err);
  }
}

export async function notifyChannelSubscriberDrop(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const bundle = getMessageBundle("channel_subscriber_drop", lang);
    const channelTitle = String(
      details.title || details.channelTitle || bundle.defaultTitle
    ).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";
    const previousSubscribers = Number(details.previousSubscribers ?? 0);
    const currentSubscribers = Number(details.currentSubscribers ?? 0);
    const delta = formatSignedDelta(details.delta ?? currentSubscribers - previousSubscribers);

    const title = bundle.title;
    const message = bundle.body(
      channelTitle,
      handleText,
      previousSubscribers,
      currentSubscribers,
      delta
    );

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_SUBSCRIBER_DROP
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Subscriber Drop",
        `Channel "${channelTitle}"${handleText} subscribers dropped from ${previousSubscribers} to ${currentSubscribers} (${delta}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelSubscriberDrop Error]:", err?.message || err);
  }
}

export async function notifyChannelAdminAccessLost(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const bundle = getMessageBundle("channel_admin_lost", lang);
    const channelTitle = String(
      details.title || details.channelTitle || bundle.defaultTitle
    ).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";
    const pausedCampaigns = Number(details.pausedCampaigns ?? 0);
    const pausedLine =
      pausedCampaigns > 0 ? `• ${bundle.pausedPrefix}: ${pausedCampaigns}\n` : "";

    const title = bundle.title;
    const message = bundle.body(channelTitle, handleText, pausedLine);

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_ADMIN_LOST
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Admin Access Lost",
        `Bot lost admin permissions in "${channelTitle}"${handleText} (Owner: ${ownerId}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelAdminAccessLost Error]:", err?.message || err);
  }
}

export async function notifyChannelArchiveBlocked(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const bundle = getMessageBundle("channel_archive_blocked", lang);
    const channelTitle = String(
      details.title || details.channelTitle || bundle.defaultTitle
    ).trim();
    const activeCampaignsCount = Number(details.activeCampaignsCount ?? 0);
    const pendingEarningsCount = Number(details.pendingEarningsCount ?? 0);
    const activeLine =
      activeCampaignsCount > 0 ? `• ${bundle.activePrefix}: ${activeCampaignsCount}\n` : "";
    const pendingLine =
      pendingEarningsCount > 0 ? `• ${bundle.pendingPrefix}: ${pendingEarningsCount}\n` : "";

    const title = bundle.title;
    const message = bundle.body(channelTitle, activeLine, pendingLine);

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_ARCHIVED_BLOCKED
    );
  } catch (err) {
    console.error("[TG Ads notifyChannelArchiveBlocked Error]:", err?.message || err);
  }
}

export async function notifyAdmins(title, message) {
  try {
    await insertNotificationRecord({
      userId: "ADMIN",
      targetTelegramId: "ADMIN",
      title,
      message,
      type: NOTIFICATION_TYPES.ADMIN
    });

    const adminList =
      ADMIN_IDS instanceof Set
        ? Array.from(ADMIN_IDS)
        : Array.isArray(ADMIN_IDS)
          ? ADMIN_IDS
          : [];

    const uniqueAdminIds = Array.from(
      new Set(
        adminList
          .map((adminId) => String(adminId || "").trim())
          .filter(Boolean)
      )
    );

    if (uniqueAdminIds.length > 0) {
      scheduleNonBlockingDelivery(() =>
        deliverInBatches(uniqueAdminIds, title, message)
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyAdmins Error]:", err?.message || err);
  }
}
