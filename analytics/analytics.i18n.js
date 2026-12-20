export const analyticsI18n = {
  en: {
    impressions: 'Impressions',
    clicks: 'Clicks',
    ctr: 'CTR',
    spend: 'Spend',
    cpm: 'CPM',
    cpc: 'CPC',
    placements: 'Placements',
    updated: 'Updated',
    range7d: '7D',
    range30d: '30D',
    rangeAll: 'All',
    stats: 'Stats',
    campaignStats: 'Campaign Stats',
    close: 'Close',
    loading: 'Loading',
    noData: 'No data',
  },
  ar: {
    impressions: 'Impressions',
    clicks: 'Clicks',
    ctr: 'CTR',
    spend: 'Spend',
    cpm: 'CPM',
    cpc: 'CPC',
    placements: 'Placements',
    updated: 'Updated',
    range7d: '7D',
    range30d: '30D',
    rangeAll: 'All',
    stats: 'Stats',
    campaignStats: 'Campaign Stats',
    close: 'Close',
    loading: 'Loading',
    noData: 'No data',
  },
};

export function getAnalyticsDict(lang = 'en') {
  return lang === 'ar' ? analyticsI18n.ar : analyticsI18n.en;
}
