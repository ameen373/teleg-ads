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

export async function notifyBudgetRewardClaimable(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || "الحملة الإعلانية"
    ).trim();
    const budgetVal = Number(details.budgetUsd ?? details.budget ?? 0);
    const rewardPct = Number(details.rewardPercentage ?? 0);
    const rewardAmountVal = Number(details.rewardAmountUsd ?? details.amountUsd ?? 0);

    const budgetFormatted = Number.isFinite(budgetVal) ? budgetVal.toFixed(2) : "0.00";
    const rewardFormatted = Number.isFinite(rewardAmountVal)
      ? rewardAmountVal.toFixed(2)
      : "0.00";
    const pctFormatted = Number.isFinite(rewardPct) ? rewardPct : 0;

    const title = "مكافأة استهلاك الميزانية جاهزة للمطالبة! 🎉";
    const message =
      `تم استهلاك ميزانية حملتك "${campaignTitle}" ($${budgetFormatted}) بالكامل.\n` +
      `• نسبة المكافأة: ${pctFormatted}%\n` +
      `• قيمة المكافأة المتاحة: $${rewardFormatted}\n` +
      `يمكنك الآن التوجه إلى المحفظة والضغط على "إضافة المكافأة إلى الرصيد" لإضافتها إلى رصيدك الإعلاني.`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimable");
  } catch (err) {
    console.error("[notifyBudgetRewardClaimable Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimed(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || "الحملة الإعلانية"
    ).trim();
    const rewardPct = Number(details.rewardPercentage ?? 0);
    const rewardAmountVal = Number(details.rewardAmountUsd ?? details.amountUsd ?? 0);
    const newBalanceVal = Number(details.newBalanceUsd ?? details.balanceUsd ?? 0);

    const rewardFormatted = Number.isFinite(rewardAmountVal)
      ? rewardAmountVal.toFixed(2)
      : "0.00";
    const balanceFormatted = Number.isFinite(newBalanceVal)
      ? newBalanceVal.toFixed(2)
      : "0.00";
    const pctFormatted = Number.isFinite(rewardPct) ? rewardPct : 0;

    const title = "تمت إضافة مكافأة الميزانية إلى رصيدك! ✅";
    const message =
      `تم صرف مكافأة استهلاك الميزانية (${pctFormatted}%) للحملة "${campaignTitle}" بقيمة $${rewardFormatted} وإضافتها إلى رصيدك الإعلاني بنجاح.\n` +
      `• رصيدك الإعلاني الحالي: $${balanceFormatted}`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimed");
  } catch (err) {
    console.error("[notifyBudgetRewardClaimed Error]:", err?.message || err);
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
// يصدّر: sendSystemNotification وnotifyBudgetRewardClaimable وnotifyBudgetRewardClaimed وnotifyAdmins.
// يرتبط بـ: bot/botCommands.js وservices/campaignService.js وservices/walletService.js وjobs/releaseEarningsJob.js وroutes/channelRoutes.js وroutes/walletRoutes.js وroutes/supportRoutes.js وroutes/adminRoutes.js.
