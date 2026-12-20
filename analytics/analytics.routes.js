import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware.js';
import { getSummaryHandler, getSeriesHandler } from './analytics.controller.js';

const router = Router();

router.get('/campaigns/:id/analytics/summary', authMiddleware, getSummaryHandler);
router.get('/campaigns/:id/analytics/series', authMiddleware, getSeriesHandler);

export default router;
