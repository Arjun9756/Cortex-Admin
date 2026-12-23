import { Router } from 'express';
import { ComplianceController } from './compliance.controller.js';
import { requireAdmin } from '../../middleware/auth.middleware.js';

const router = Router();

router.use(requireAdmin);

router.get('/overview', ComplianceController.getOverview);
router.put('/client/:clientId', ComplianceController.updateClient);

export default router;
