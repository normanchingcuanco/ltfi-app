const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const Food = require('../models/Food');
const Recipe = require('../models/Recipe');
const Weight = require('../models/Weight');
const { syncProfileToLatest } = require('../controllers/weightController');

const router = express.Router();

const UNITS = ['g', 'kg', 'ml', 'L', 'cup', 'tbsp', 'tsp', 'oz', 'pc', 'pack', 'serving'];

// The only place that decides who is calling.
// Now: one secret in the Authorization header maps to one user (MCP_USER_ID).
// The space after Bearer is optional because the connector form can drop it.
// Later: replace this with a per-user token lookup. The tools below do not change.
const resolveUserId = (authHeader) => {
  const expected = process.env.MCP_SECRET;
  const userId = process.env.MCP_USER_ID;
  if (!expected || !userId || !authHeader) return null;
  if (!mongoose.Types.ObjectId.isValid(userId)) return null;
  const match = /^Bearer\s*(.+)$/i.exec(String(authHeader).trim());
  if (!match) return null;
  const a = Buffer.from(match[1].trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return userId;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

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

  server.registerTool(
    'add_recipe',
    {
      title: 'Add recipe to LTFI',
      description:
        'Save a recipe to the user\'s recipes in LTFI. Each ingredient\'s macros are for the FULL amount used in the recipe ' +
        '(for example 200 g of chicken means the macros of 200 g, not per 100 g). ' +
        'Put raw or cooked in the ingredient name, for example "Chicken breast, raw". ' +
        '"servings" is how many servings the whole recipe makes. ' +
        'Always show the user every ingredient with its grams and macros, plus the totals and the per serving numbers, ' +
        'and get their approval before calling this. ' +
        'If a recipe with the same name already exists, nothing is saved.',
      inputSchema: {
        name: z.string().min(1).describe('Recipe name'),
        servings: z.number().positive().default(1).describe('How many servings the whole recipe makes'),
        notes: z.string().optional().describe('Optional notes, for example cooking method'),
        ingredients: z.array(z.object({
          name: z.string().min(1).describe('Ingredient name, including raw or cooked'),
          quantity: z.number().positive().describe('Amount used in the recipe'),
          unit: z.enum(UNITS).default('g'),
          calories: z.number().min(0).describe('Calories for the full quantity'),
          protein: z.number().min(0).default(0).describe('grams, for the full quantity'),
          carbohydrates: z.number().min(0).default(0).describe('grams, for the full quantity'),
          fat: z.number().min(0).default(0).describe('grams, for the full quantity')
        })).min(1)
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    async (args) => {
      if (!userId) {
        return { content: [{ type: 'text', text: 'Unauthorized.' }], isError: true };
      }
      try {
        const name = args.name.trim();
        const existing = await Recipe.findOne({
          user: userId,
          name: new RegExp('^' + escapeRegex(name) + '$', 'i')
        });
        if (existing) {
          return {
            content: [{
              type: 'text',
              text: `Not saved. A recipe named "${existing.name}" already exists. Edit it in the app, or use a different name.`
            }]
          };
        }

        const recipe = await Recipe.create({
          user: userId,
          name,
          servings: args.servings,
          notes: args.notes,
          ingredients: args.ingredients.map((i) => ({
            name: i.name.trim(),
            quantity: i.quantity,
            unit: i.unit,
            calories: i.calories,
            protein: i.protein,
            carbs: i.carbohydrates,
            fat: i.fat
          }))
        });

        const s = recipe.servings || 1;
        return {
          content: [{
            type: 'text',
            text:
              `Saved recipe "${recipe.name}" with ${recipe.ingredients.length} ingredients. ` +
              `Total: ${round1(recipe.totalCalories)} kcal, ${round1(recipe.totalProtein)} g protein, ` +
              `${round1(recipe.totalCarbs)} g carbohydrates, ${round1(recipe.totalFat)} g fat. ` +
              `Per serving (${s}): ${round1(recipe.totalCalories / s)} kcal, ${round1(recipe.totalProtein / s)} g protein, ` +
              `${round1(recipe.totalCarbs / s)} g carbohydrates, ${round1(recipe.totalFat / s)} g fat.`
          }]
        };
      } catch (err) {
        console.error('MCP add_recipe error:', err.message);
        return { content: [{ type: 'text', text: 'Could not save the recipe.' }], isError: true };
      }
    }
  );

  server.registerTool(
    'log_weight',
    {
      title: 'Log weight in LTFI',
      description:
        'Log a weigh-in in LTFI. The app stores weight in kilograms. If the user gives pounds, set unit to lb and it is converted. ' +
        'Logging also updates the user\'s current weight and recalculates their calorie and macro goals, ' +
        'so always show the user the weight and date and get their approval before calling this. ' +
        'Date is optional and defaults to now. Photos are not supported here, the user adds those in the app.',
      inputSchema: {
        weight: z.number().positive().describe('Body weight'),
        unit: z.enum(['kg', 'lb']).default('kg'),
        date: z.string().optional().describe('Optional date as YYYY-MM-DD. Defaults to now.'),
        notes: z.string().optional().describe('Optional note')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    async (args) => {
      if (!userId) {
        return { content: [{ type: 'text', text: 'Unauthorized.' }], isError: true };
      }
      try {
        const kg = round2(args.unit === 'lb' ? args.weight / 2.20462 : args.weight);
        if (kg < 20 || kg > 400) {
          return {
            content: [{ type: 'text', text: `Not saved. ${kg} kg looks like a typo. Check the number and unit.` }],
            isError: true
          };
        }

        let loggedAt = new Date();
        if (args.date) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
            return { content: [{ type: 'text', text: 'Not saved. Date must be YYYY-MM-DD.' }], isError: true };
          }
          loggedAt = new Date(`${args.date}T12:00:00+08:00`);
          if (Number.isNaN(loggedAt.getTime())) {
            return { content: [{ type: 'text', text: 'Not saved. That date is not valid.' }], isError: true };
          }
        }

        const entry = await Weight.create({
          user: userId,
          weight: kg,
          notes: args.notes,
          loggedAt
        });

        const profile = await syncProfileToLatest(userId);
        const day = entry.loggedAt.toISOString().slice(0, 10);

        let text = `Logged ${kg} kg for ${day}.`;
        if (profile) {
          text +=
            ` Profile current weight is now ${profile.currentWeight} kg, maintenance ${profile.dailyCalorieGoal} kcal, ` +
            `macro goals ${profile.macroGoals.protein} g protein, ${profile.macroGoals.carbs} g carbohydrates, ${profile.macroGoals.fat} g fat.`;
        }
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        console.error('MCP log_weight error:', err.message);
        return { content: [{ type: 'text', text: 'Could not log the weight.' }], isError: true };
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

  // Safe diagnostic: never prints any part of the header.
  console.log(`MCP request methods=${methods} authHeader=${authHeader ? 'present' : 'missing'} authorized=${userId ? 'yes' : 'no'}`);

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