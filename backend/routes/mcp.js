const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const Food = require('../models/Food');

const router = express.Router();

const UNITS = ['g', 'kg', 'ml', 'L', 'cup', 'tbsp', 'tsp', 'oz', 'pc', 'pack', 'serving'];

// The only place that decides who is calling.
// Now: one secret in the Authorization header maps to one user (MCP_USER_ID).
// Later: replace this with a per-user token lookup. The tools below do not change.
const resolveUserId = (authHeader) => {
  const expected = process.env.MCP_SECRET;
  const userId = process.env.MCP_USER_ID;
  if (!expected || !userId || !authHeader) return null;
  if (!mongoose.Types.ObjectId.isValid(userId)) return null;
  const match = /^Bearer\s+(.+)$/i.exec(String(authHeader));
  if (!match) return null;
  const a = Buffer.from(match[1].trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return userId;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getServer = (userId) => {
  const server = new McpServer({ name: 'ltfi', version: '1.0.0' });

  server.registerTool(
    'add_food',
    {
      title: 'Add food to LTFI',
      description:
        'Save a food to the user\'s My Foods in LTFI. Macros are for ONE serving, which is servingSize plus servingUnit. ' +
        'Always show the user the numbers and get their approval before calling this. ' +
        'If a food with the same name already exists in their My Foods, nothing is saved and the existing one is returned.',
      inputSchema: {
        name: z.string().min(1).describe('Food name with brand, for example McDonald\'s Big Mac'),
        calories: z.number().min(0),
        protein: z.number().min(0).default(0).describe('grams'),
        carbohydrates: z.number().min(0).default(0).describe('grams'),
        fat: z.number().min(0).default(0).describe('grams'),
        fiber: z.number().min(0).default(0).describe('grams'),
        sodium: z.number().min(0).default(0).describe('milligrams'),
        sugar: z.number().min(0).default(0).describe('grams'),
        servingSize: z.number().positive().describe('Amount the macros are for, for example 100 or 1'),
        servingUnit: z.enum(UNITS).describe('Unit for servingSize')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    async (args) => {
      if (!userId) {
        return { content: [{ type: 'text', text: 'Unauthorized.' }], isError: true };
      }
      try {
        const name = args.name.trim();
        const existing = await Food.findOne({
          createdBy: userId,
          name: new RegExp('^' + escapeRegex(name) + '$', 'i')
        });
        if (existing) {
          return {
            content: [{
              type: 'text',
              text: `Not saved. "${existing.name}" already exists in My Foods (${existing.calories} kcal per ${existing.servingSize} ${existing.servingUnit}). Edit it in the app, or use a different name.`
            }]
          };
        }

        const food = await Food.create({
          name,
          calories: args.calories,
          protein: args.protein,
          carbs: args.carbohydrates,
          fat: args.fat,
          fiber: args.fiber,
          sodium: args.sodium,
          sugar: args.sugar,
          servingSize: args.servingSize,
          servingUnit: args.servingUnit,
          source: 'custom',
          createdBy: userId
        });

        return {
          content: [{
            type: 'text',
            text: `Saved "${food.name}" to My Foods: ${food.calories} kcal per ${food.servingSize} ${food.servingUnit}.`
          }]
        };
      } catch (err) {
        console.error('MCP add_food error:', err.message);
        return { content: [{ type: 'text', text: 'Could not save the food.' }], isError: true };
      }
    }
  );

  return server;
};

router.post('/', async (req, res) => {
  const authHeader = req.headers.authorization;
  const userId = resolveUserId(authHeader);

  // The handshake and tool listing are open. Running any tool needs the secret.
  const messages = Array.isArray(req.body) ? req.body : [req.body];
  const methods = messages.map((m) => (m && m.method) || 'none').join(',');
  const callsATool = messages.some((m) => m && m.method === 'tools/call');

  // Diagnostic line. Never prints the secret, only whether a header arrived and how long it is.
  console.log(
    `MCP request methods=${methods} authHeader=${authHeader ? 'present' : 'missing'} ` +
    `headerLength=${authHeader ? String(authHeader).length : 0} ` +
    `scheme=${authHeader ? String(authHeader).split(' ')[0] : 'none'} ` +
    `authorized=${userId ? 'yes' : 'no'} ua=${req.headers['user-agent'] || 'none'}`
  );

  if (callsATool && !userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    // Stateless: a fresh server and transport per request
    const server = getServer(userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null
      });
    }
  }
});

const methodNotAllowed = (req, res) => res.status(405).json({
  jsonrpc: '2.0',
  error: { code: -32000, message: 'Method not allowed.' },
  id: null
});
router.get('/', methodNotAllowed);
router.delete('/', methodNotAllowed);

module.exports = router;