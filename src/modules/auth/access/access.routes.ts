import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import * as ctrl from './access.controller.js';
import { HardwareKeyChallengeBody } from './access.validators.js';

const authAccessRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/admin/hardware-key-challenge',
    { schema: { body: HardwareKeyChallengeBody } },
    async (req) => ctrl.hardwareKeyChallenge({ body: req.body }),
  );
};

export default authAccessRoutes;
