import { BOT_TOKEN, ADMIN_IDS } from "../config/envConfig.js";
import { collections } from "../config/firebaseConfig.js";
import { bot, telegramApi } from "./telegramBot.js";

export async function sendSystemNotification(userId, title, message, type = "info") {
  if (!userId) return;
  try {
    const targetStr = String(userId);
    const notifRef = collections.notifications.doc();
    await notifRef.set({
      id: notifRef.id,
      userId: targetStr,
      targetTelegramId: targetStr,
      title,
      message,
      type,
      read: false,
      createdAt: Date.now()
    });

    if (BOT_TOKEN && targetStr !== "ADMIN" && /^\d+$/.test(targetStr)) {
      try {
        if (bot) {
          await bot.sendMessage(targetStr, `🔔 *${title}*\n\n${message}`, {
            parse_mode: "Markdown"
          });
        } else {
          await telegramApi("sendMessage", {
            chat_id: targetStr,
            text: `🔔 *${title}*\n\n${message}`,
            parse_mode: "Markdown"
          });
        }
      } catch {
        // تجاهل إذا لم يبدأ المستخدم محادثة خاصة مع البوت بعد
      }
    }
  } catch (err) {
    console.error("[sendSystemNotification Error]:", err.message);
  }
}

export async function notifyAdmins(title, message) {
  await sendSystemNotification("ADMIN", title, message, "admin");
  for (const adminId of ADMIN_IDS) {
    await sendSystemNotification(adminId, title, message, "admin");
  }
}

// روابط الملف:
// يستورد من: ../config/envConfig.js و../config/firebaseConfig.js و./telegramBot.js.
// يصدّر: sendSystemNotification وnotifyAdmins.
// يرتبط بـ: bot/botCommands.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/channelRoutes.js وroutes/walletRoutes.js وroutes/supportRoutes.js وroutes/adminRoutes.js.
