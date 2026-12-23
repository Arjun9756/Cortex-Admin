import { Request, Response } from 'express';
import { ComplianceModel } from './compliance.model.js';

export const ComplianceController = {
    async getOverview(req: Request, res: Response) {
        try {
            const hours = req.query.hours ? parseInt(String(req.query.hours), 10) : 720;
            const data = await ComplianceModel.getOverview(hours);
            res.status(200).json({ success: true, data });
        } catch (error: any) {
            res.status(500).json({ success: false, message: error.message || 'Failed to load compliance overview' });
        }
    },

    async updateClient(req: Request, res: Response) {
        try {
            const clientId = String(req.params.clientId || '').trim();
            if (!clientId) {
                return res.status(400).json({ success: false, message: 'Missing clientId' });
            }
            const record = await ComplianceModel.upsert(clientId, req.body || {});
            res.status(200).json({
                success: true,
                data: record,
                message: 'Compliance & Terms record saved'
            });
        } catch (error: any) {
            const status = /not found/i.test(error?.message || '') ? 404 : 400;
            res.status(status).json({ success: false, message: error.message || 'Failed to update compliance record' });
        }
    }
};
