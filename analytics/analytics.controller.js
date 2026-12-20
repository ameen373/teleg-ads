import { getCampaignSummary, getCampaignSeries } from './analytics.service.js';

function parseCampaignId(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error('Invalid campaign id');
    err.statusCode = 400;
    throw err;
  }
  return id;
}

function getUserContext(req) {
  const user = req.user || req.auth || {};
  return {
    userId: user.id ?? user.userId ?? user.telegram_id,
    role: user.role || 'user',
  };
}

export async function getSummaryHandler(req, res, next) {
  try {
    const campaignId = parseCampaignId(req.params.id);
    const range = req.query.range || 'all';
    const userContext = getUserContext(req);

    const summary = await getCampaignSummary(campaignId, range, userContext);
    return res.status(200).json({ ok: true, data: summary });
  } catch (err) {
    return next(err);
  }
}

export async function getSeriesHandler(req, res, next) {
  try {
    const campaignId = parseCampaignId(req.params.id);
    const range = req.query.range || '30d';
    const userContext = getUserContext(req);

    const series = await getCampaignSeries(campaignId, range, userContext);
    return res.status(200).json({ ok: true, data: series });
  } catch (err) {
    return next(err);
  }
}
