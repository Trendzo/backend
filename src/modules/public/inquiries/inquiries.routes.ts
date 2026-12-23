import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import * as ctrl from './inquiries.controller.js';
import { CreateInquiryBody } from './inquiries.validators.js';

/**
 * PUBLIC — no auth. Receives the Contact and Store-partner forms from trendzonow.com
 * (CORS reflects any origin) and files them as website inquiries for the admin portal.
 *
 *   POST /api/v1/public/inquiries
 */
const publicInquiryRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/', { schema: { body: CreateInquiryBody } }, async (req, reply) => {
    const res = await ctrl.createInquiry({ body: req.body, ip: req.ip });
    return reply.status(201).send(res);
  });
};

export default publicInquiryRoutes;
