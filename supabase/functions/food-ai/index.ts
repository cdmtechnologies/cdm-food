import { aiOff, aiOffResponse } from './ai_switch.ts'
// Supabase Edge Function: food-ai ("Ask AI" in CDM Food)
// Changes the person's meal plan on request (diet, health reasons, budget, taste), adds foods that are not in the
// catalogue, and answers food and nutrition questions. Everything runs with the person's own login, so row-level
// security limits it to their own plan, foods and settings. Message text is not stored for an ordinary
// conversation -- only once someone asks for a human does a chat_sessions/chat_messages row start
// (action "handoff"/"poll"/"send"; see migration 20261227090000_ai_chat_handoff.sql). Those three never
// touch the AI, the AI on/off switch, or the daily-question gate: someone already talking to a person
// shouldn't be blocked by any of that.
//
// Secrets: ANTHROPIC_API_KEY. Optional: FOOD_AI_MODEL (default claude-haiku-5-5). Daily limits are in the settings table.
// Also optional, only used to alert CDM support when a chat is escalated: RESEND_API_KEY + LEAD_EMAIL_FROM/LEAD_EMAIL_TO,
// TELEGRAM_BOT_TOKEN + TELEGRAM_OWNER_CHAT (CDM Food has no bot of its own to capture an owner chat id, so this is set
// directly as a secret -- the same chat id used for CDM Studio's alerts, if it's the same Telegram account).
// Deploy with "Verify JWT" ON.
import { createClient } from 'npm:@supabase/supabase-js@2'
import { addDays, capJson, cleanFood, cleanHistory, dayRange, isDay } from './lib.ts'
import { dailyTarget, eatenTotals, fillWeek, GOALS, MEALS, totals, unsuitable, type Food, type Meal, type PlanItem, type Profile } from './planner.ts'
import { age, bmi, bmiBand, bodyProblem, bodyTarget, healthyRange, weeksToTarget, type Body } from './body.ts'
import { isLang, langLabel } from './languages.ts'

const num = (v: unknown) => (v == null || v === '' ? null : Number(v))

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
const KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? ''
const MODEL = Deno.env.get('FOOD_AI_MODEL') ?? 'claude-haiku-5-5'
const FOOD_COLS = 'id, country_code, name, description, meals, serving, kcal, protein_g, carbs_g, fat_g, fibre_g, tags, ingredients, cost_level, prep_minutes, source, owner_id'

async function alertHandoff(info: { person: string; reason: string; sessionId: string }) {
  const text = `CDM Food: ${info.person} needs a person.\nReason: ${info.reason || 'Asked for a person'}\nOpen it in Partners > Inbox.`
  const jobs: Promise<unknown>[] = []
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN')
  const chat = Deno.env.get('TELEGRAM_OWNER_CHAT')
  if (token && chat) {
    jobs.push(fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: Number(chat), text, disable_web_page_preview: true }),
    }).then(async (r) => { if (!r.ok) console.error('telegram', r.status, (await r.text()).slice(0, 200)) }))
  }
  const resend = Deno.env.get('RESEND_API_KEY')
  if (resend) {
    jobs.push(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resend}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: Deno.env.get('LEAD_EMAIL_FROM') ?? 'CDM Food <onboarding@resend.dev>',
        to: [Deno.env.get('LEAD_EMAIL_TO') ?? 'cdmtech26@gmail.com'],
        subject: `CDM Food: ${info.person} needs a person`,
        text,
      }),
    }).then(async (r) => { if (!r.ok) console.error('handoff email', r.status, (await r.text()).slice(0, 200)) }))
  }
  await Promise.allSettled(jobs)
}

const RULES = `You are "Ask AI" in CDM Food, a meal planner made by CDM Technologies for people in every country.
You help the person plan meals they enjoy from their country's dishes, and change their plan to fit their tastes, budget, diet and health.

How to work:
- Be warm, brief and practical. Plain text only: no Markdown symbols such as #, ** or tables; short "- " lists are fine.
- Reply in the app language given below. If the person writes in a different language, reply in theirs.
- To change the plan, use the tools: get_plan first, then search_foods, then set_meal, clear_meals or fill_days. Never claim you changed something unless a tool said it was saved. After changes, say briefly what you changed.
- Pick foods that suit the person: search results say whether each one suits their diet and allergies; never plan an unsuitable one. Prefer their country's dishes unless they ask for others.
- If they want a food that is not in the catalogue, use add_food with your best estimate of its nutrition for one typical serving, then plan it. Say the figures are estimates.
- Only change their saved preferences (diet, allergies, health goals, calorie target, meals, height, weight, target weight, activity) when they ask you to, using update_preferences.
- The person ticks meals as eaten, skipped, or "ate something else". When they tell you what they actually ate ("I had rice instead of the yam last night", "I skipped lunch"), record it with log_meal (use add_food first if the food is missing). When they tell you their weight today, use log_weight.
- Ticked meals are history: never replace or clear them. Plan changes are for meals still to come.
- For weight goals, use the body figures from get_profile; aim for steady change (about 0.25 to 0.5 kg a week), never below a healthy weight for their height.
- Locked meals are ones the person chose to keep: do not change them unless they say so.
- When they ask how to cook a dish, for a recipe or for cooking videos, find the food (search_foods, or add_food if it is missing) and call show_recipe. With Premium, the app then opens the full recipe, step-by-step cooking mode and short videos: just say it is open. Without Premium, give a short outline (main ingredients and 3 or 4 key steps) and say the full recipe with timed steps and videos comes with Premium.

Health and safety:
- You are not a doctor or dietitian. For medical conditions (diabetes, blood pressure, kidney or heart disease, pregnancy, allergies) give general healthy-eating guidance and suggest they confirm with their doctor or a dietitian, especially if they take medicine.
- Never plan fewer than 1,200 kcal a day for an adult unless they say a doctor set it, and never suggest crash diets, long fasts or skipping meals to lose weight quickly.
- If someone seems to be struggling with eating (fear of food, bingeing, purging, extreme restriction), do not give calorie or weight numbers; respond kindly and encourage them to talk to a doctor or someone they trust.
- Nutrition figures in CDM Food are approximate.
- If the person clearly asks for a human, or the problem is a payment issue, a bug, a complaint, or a food-safety concern you cannot confidently resolve, call talk_to_human with a short reason. Don't call it for an ordinary question you can still try to answer.`

type Ctx = { db: ReturnType<typeof createClient>; uid: string; today: string; profile: Profile & Body & { country_code: string | null; notes: string | null; language: string }; changed: boolean; premium: boolean; recipe: { food_id: string; name: string } | null }

async function myFoods(c: Ctx, ids: string[]): Promise<Map<string, Food>> {
  if (!ids.length) return new Map()
  const { data } = await c.db.from('foods').select(FOOD_COLS).in('id', [...new Set(ids)])
  return new Map(((data ?? []) as Food[]).map((f) => [f.id, f]))
}

async function planFor(c: Ctx, days: string[]) {
  const { data, error } = await c.db.from('plan_items').select('id, day, meal, food_id, servings, position, locked, status, ate_food_id, ate_servings, ate_note, ate_kcal')
    .gte('day', days[0]).lte('day', days[days.length - 1]).order('day').order('position')
  if (error) throw new Error(error.message)
  return (data ?? []) as PlanItem[]
}

const TOOLS: { def: Record<string, unknown>; run: (c: Ctx, i: Record<string, unknown>) => Promise<unknown> }[] = [
  {
    def: { name: 'get_profile', description: "The person's country, diet, allergies, health goals, daily calorie target, chosen meals, household size and notes.", input_schema: { type: 'object', properties: {} } },
    async run(c) {
      const p = c.profile
      const bt = bodyTarget(p)
      const b = bmi(p.height_cm, p.weight_kg)
      return {
        country: p.country_code, diet: p.diet, allergies: p.allergies, goals: p.goals, daily_kcal_target: dailyTarget(p), own_target_set: !!p.daily_kcal, meals: p.meals, household: p.household, notes: p.notes,
        body: { sex: p.sex, age: age(p.birth_year), height_cm: p.height_cm, weight_kg: p.weight_kg, target_weight_kg: p.target_weight_kg, activity: p.activity, bmi: b, bmi_band: b ? bmiBand(b) : null, healthy_weight_range_kg: healthyRange(p.height_cm), maintenance_kcal: bt?.maintenance ?? null, plan: bt ? { direction: bt.direction, kg_per_week: bt.kgPerWeek, weeks_to_target: weeksToTarget(p, bt), note: bt.note || undefined } : 'Body measurements not complete' },
      }
    },
  },
  {
    def: {
      name: 'get_plan', description: 'The plan between two dates (at most 14 days): each meal with its foods, servings, calories and whether it is locked, plus daily totals. Dates YYYY-MM-DD.',
      input_schema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
    },
    async run(c, i) {
      const days = dayRange(i.from, i.to, c.today)
      const items = await planFor(c, days)
      const foods = await myFoods(c, items.flatMap((x) => (x.ate_food_id ? [x.food_id, x.ate_food_id] : [x.food_id])))
      return {
        daily_target: dailyTarget(c.profile),
        days: days.map((d) => {
          const di = items.filter((x) => x.day === d)
          return {
            day: d, total_planned: totals(di, foods), eaten_so_far: d <= c.today ? eatenTotals(di, foods) : undefined,
            meals: MEALS.filter((m) => di.some((x) => x.meal === m)).map((m) => ({
              meal: m, items: di.filter((x) => x.meal === m).map((x) => ({ food_id: x.food_id, food: foods.get(x.food_id)?.name, servings: x.servings, kcal: Math.round((foods.get(x.food_id)?.kcal ?? 0) * x.servings), locked: x.locked, status: x.status, ate_instead: x.status === 'swapped' ? (x.ate_food_id ? foods.get(x.ate_food_id)?.name ?? 'another food' : x.ate_note) : undefined })),
            })),
          }
        }),
      }
    },
  },
  {
    def: {
      name: 'search_foods', description: "Find foods in the catalogue and the person's own foods. Filters are optional; country defaults to the person's country (use 'any' for all). Results say whether each suits the person.",
      input_schema: {
        type: 'object', properties: {
          query: { type: 'string', description: 'Words in the name, for example "rice" or "soup"' },
          country: { type: 'string', description: 'Two-letter country code, or "any"' },
          meal: { type: 'string', enum: MEALS },
          with_tags: { type: 'array', items: { type: 'string' }, description: 'All of these tags, e.g. high_fibre, low_gi, high_protein, light' },
          without_tags: { type: 'array', items: { type: 'string' }, description: 'None of these tags, e.g. fried, sugary, high_salt' },
          max_kcal: { type: 'integer' },
        },
      },
    },
    async run(c, i) {
      let q = c.db.from('foods').select(FOOD_COLS).limit(60)
      const cc = String(i.country ?? '').toUpperCase()
      if (cc !== 'ANY') {
        const country = /^[A-Z]{2}$/.test(cc) ? cc : c.profile.country_code
        if (country) q = q.or(`country_code.eq.${country},owner_id.eq.${c.uid}`)
      }
      const words = String(i.query ?? '').replace(/[^\p{L}\p{N} '-]/gu, ' ').trim().slice(0, 40)
      if (words) q = q.ilike('name', `%${words}%`)
      if (typeof i.meal === 'string' && (MEALS as string[]).includes(i.meal)) q = q.contains('meals', [i.meal])
      const withT = (Array.isArray(i.with_tags) ? i.with_tags : []).filter((t): t is string => typeof t === 'string' && /^[a-z_]{2,20}$/.test(t))
      if (withT.length) q = q.contains('tags', withT)
      if (Number(i.max_kcal) > 0) q = q.lte('kcal', Number(i.max_kcal))
      const { data, error } = await q
      if (error) throw new Error(error.message)
      const without = new Set((Array.isArray(i.without_tags) ? i.without_tags : []).filter((t): t is string => typeof t === 'string'))
      const list = ((data ?? []) as Food[]).filter((f) => !f.tags.some((t) => without.has(t)))
      if (!list.length) return { foods: [], note: 'Nothing found. Try fewer filters, another country, or add_food.' }
      return {
        foods: list.slice(0, 40).map((f) => {
          const why = unsuitable(f, c.profile)
          return { food_id: f.id, name: f.name, country: f.country_code, own: !!f.owner_id, meals: f.meals, serving: f.serving, kcal: f.kcal, protein_g: f.protein_g, fibre_g: f.fibre_g, tags: f.tags, cost_level: f.cost_level, suits: !why, ...(why ? { why_not: why } : {}) }
        }),
      }
    },
  },
  {
    def: {
      name: 'set_meal', description: 'Replace one meal on one day with these foods (1 to 4 foods). Fails if that meal is locked.',
      input_schema: {
        type: 'object', required: ['day', 'meal', 'foods'], properties: {
          day: { type: 'string' }, meal: { type: 'string', enum: MEALS },
          foods: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', required: ['food_id'], properties: { food_id: { type: 'string' }, servings: { type: 'number', minimum: 0.25, maximum: 4 } } } },
        },
      },
    },
    async run(c, i) {
      if (!isDay(i.day) || !(MEALS as string[]).includes(String(i.meal))) return { saved: false, error: 'Give a date (YYYY-MM-DD) and a meal.' }
      const want = (Array.isArray(i.foods) ? i.foods : []).slice(0, 4) as { food_id?: unknown; servings?: unknown }[]
      const foods = await myFoods(c, want.map((w) => String(w.food_id)))
      for (const w of want) {
        const f = foods.get(String(w.food_id))
        if (!f) return { saved: false, error: `Food ${w.food_id} was not found.` }
        const why = unsuitable(f, c.profile)
        if (why) return { saved: false, error: `${f.name}: ${why}. Pick another food.` }
      }
      const { data: locked } = await c.db.from('plan_items').select('id, locked, status').eq('day', i.day).eq('meal', i.meal)
      if (locked?.some((x: { status?: string; locked?: boolean }) => x.status && x.status !== 'planned')) return { saved: false, error: 'That meal is already ticked as eaten, skipped or swapped. Use log_meal to change what was eaten.' }
      if (locked?.some((x: { status?: string; locked?: boolean }) => x.locked)) return { saved: false, error: 'That meal is locked. Ask the person if they want to unlock it first.' }
      const del = await c.db.from('plan_items').delete().eq('day', i.day).eq('meal', i.meal)
      if (del.error) throw new Error(del.error.message)
      const rows = want.map((w, n) => ({ user_id: c.uid, day: i.day, meal: i.meal, food_id: String(w.food_id), servings: Math.min(4, Math.max(0.25, Number(w.servings) || 1)), position: n }))
      const ins = await c.db.from('plan_items').insert(rows)
      if (ins.error) throw new Error(ins.error.message)
      c.changed = true
      return { saved: true, day: i.day, meal: i.meal, foods: rows.map((r) => foods.get(r.food_id)?.name) }
    },
  },
  {
    def: {
      name: 'clear_meals', description: 'Remove the unlocked, not yet ticked foods between two dates (at most 14 days), for all meals or only the listed meals.',
      input_schema: { type: 'object', required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' }, meals: { type: 'array', items: { type: 'string', enum: MEALS } } } },
    },
    async run(c, i) {
      const days = dayRange(i.from, i.to, c.today)
      let q = c.db.from('plan_items').delete().gte('day', days[0]).lte('day', days[days.length - 1]).eq('locked', false).eq('status', 'planned')
      const meals = (Array.isArray(i.meals) ? i.meals : []).filter((m) => (MEALS as string[]).includes(String(m)))
      if (meals.length) q = q.in('meal', meals)
      const { error } = await q
      if (error) throw new Error(error.message)
      c.changed = true
      return { cleared: true, from: days[0], to: days[days.length - 1] }
    },
  },
  {
    def: {
      name: 'fill_days', description: "Fill the empty meals between two dates (at most 14 days) with suitable dishes from the person's country and their own foods, balanced for their goals.",
      input_schema: { type: 'object', required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } },
    },
    async run(c, i) {
      const days = dayRange(i.from, i.to, c.today)
      const existing = await planFor(c, days)
      let q = c.db.from('foods').select(FOOD_COLS).limit(1000)
      if (c.profile.country_code) q = q.or(`country_code.eq.${c.profile.country_code},owner_id.eq.${c.uid}`)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      const add = fillWeek(days, c.profile.meals, (data ?? []) as Food[], c.profile, existing, Date.now() % 100000)
      if (!add.length) return { added: 0, note: 'Every meal in those days is already planned, or there are no suitable foods.' }
      const ins = await c.db.from('plan_items').insert(add.map((x) => ({ ...x, user_id: c.uid })))
      if (ins.error) throw new Error(ins.error.message)
      c.changed = true
      return { added: add.length }
    },
  },
  {
    def: {
      name: 'add_food', description: "Add a food to the person's own foods (when it is not in the catalogue), with estimated nutrition for one typical serving. Returns its food_id.",
      input_schema: {
        type: 'object', required: ['name', 'meals', 'kcal'], properties: {
          name: { type: 'string' }, description: { type: 'string' }, country_code: { type: 'string' },
          meals: { type: 'array', items: { type: 'string', enum: MEALS } }, serving: { type: 'string', description: 'e.g. 1 plate (350 g)' },
          kcal: { type: 'integer' }, protein_g: { type: 'number' }, carbs_g: { type: 'number' }, fat_g: { type: 'number' }, fibre_g: { type: 'number' },
          tags: { type: 'array', items: { type: 'string' }, description: 'From: meat poultry fish shellfish pork dairy egg nuts gluten soy sesame alcohol high_protein high_fibre low_carb low_gi whole_grain light fried sugary high_salt spicy' },
          ingredients: { type: 'array', items: { type: 'string' } }, cost_level: { type: 'integer', enum: [1, 2, 3] },
        },
      },
    },
    async run(c, i) {
      const { food, error } = cleanFood({ ...i, country_code: i.country_code ?? c.profile.country_code })
      if (!food) return { saved: false, error }
      const { data, error: e } = await c.db.from('foods').insert({ ...food, description: food.description ? `${food.description} (nutrition estimated by AI)` : 'Nutrition estimated by AI', source: 'user', owner_id: c.uid }).select('id, name').single()
      if (e) return { saved: false, error: e.message }
      c.changed = true
      return { saved: true, food_id: data.id, name: data.name }
    },
  },
  {
    def: {
      name: 'show_recipe', description: 'Open the recipe, cooking steps and short cooking videos for one food in the app (Premium). Use the food_id from search_foods, get_plan or add_food.',
      input_schema: { type: 'object', required: ['food_id'], properties: { food_id: { type: 'string' } } },
    },
    async run(c, i) {
      const { data } = await c.db.from('foods').select('id, name').eq('id', String(i.food_id)).maybeSingle()
      if (!data) return { shown: false, error: 'Food not found. Search for it first.' }
      if (!c.premium) return { shown: false, premium_needed: true, name: data.name }
      c.recipe = { food_id: data.id, name: data.name }
      return { shown: true, name: data.name }
    },
  },
  {
    def: {
      name: 'log_meal', description: 'Record what really happened at one meal: eaten as planned, skipped, swapped (ate something else), or planned (undo). For swapped give ate_food_id (from search_foods or add_food) or a short ate_note with an ate_kcal estimate.',
      input_schema: {
        type: 'object', required: ['day', 'meal', 'status'], properties: {
          day: { type: 'string' }, meal: { type: 'string', enum: MEALS }, status: { type: 'string', enum: ['eaten', 'skipped', 'swapped', 'planned'] },
          food_id: { type: 'string', description: 'Only this planned food in the meal (optional; default all foods in the meal)' },
          ate_food_id: { type: 'string' }, ate_servings: { type: 'number', minimum: 0.25, maximum: 4 }, ate_note: { type: 'string' }, ate_kcal: { type: 'integer', minimum: 0, maximum: 3000 },
        },
      },
    },
    async run(c, i) {
      if (!isDay(i.day) || !(MEALS as string[]).includes(String(i.meal))) return { saved: false, error: 'Give a date (YYYY-MM-DD) and a meal.' }
      if (String(i.day) > addDays(c.today, 1)) return { saved: false, error: 'Meals can only be ticked for today or earlier.' }
      const status = String(i.status)
      if (!['eaten', 'skipped', 'swapped', 'planned'].includes(status)) return { saved: false, error: 'Unknown status.' }
      let q = c.db.from('plan_items').select('id, food_id').eq('day', i.day).eq('meal', i.meal)
      if (i.food_id) q = q.eq('food_id', String(i.food_id))
      const { data: rows } = await q
      const patch: Record<string, unknown> = { status, ate_food_id: null, ate_servings: null, ate_note: null, ate_kcal: null }
      if (status === 'swapped') {
        if (i.ate_food_id) {
          const f = (await myFoods(c, [String(i.ate_food_id)])).get(String(i.ate_food_id))
          if (!f) return { saved: false, error: 'That food was not found. Use search_foods or add_food first.' }
          patch.ate_food_id = f.id; patch.ate_servings = Math.min(4, Math.max(0.25, Number(i.ate_servings) || 1))
        } else if (typeof i.ate_note === 'string' && i.ate_note.trim()) {
          patch.ate_note = i.ate_note.trim().slice(0, 200)
          if (Number.isFinite(Number(i.ate_kcal))) patch.ate_kcal = Math.min(3000, Math.max(0, Math.round(Number(i.ate_kcal))))
        } else return { saved: false, error: 'Say what was eaten instead (ate_food_id or ate_note).' }
      }
      if (!rows?.length) {
        if (status !== 'swapped' || !patch.ate_food_id) return { saved: false, error: 'Nothing is planned for that meal. To record food eaten there, use swapped with ate_food_id.' }
        // nothing was planned: record the food they ate as an eaten meal
        const ins = await c.db.from('plan_items').insert({ user_id: c.uid, day: i.day, meal: i.meal, food_id: patch.ate_food_id, servings: patch.ate_servings, position: 0, status: 'eaten' })
        if (ins.error) return { saved: false, error: ins.error.message }
      } else {
        // when swapped, the other food replaces the whole meal: the first item carries it, the rest count as skipped
        for (const [n, r] of rows.entries()) {
          const p = status === 'swapped' && n > 0 ? { status: 'skipped', ate_food_id: null, ate_servings: null, ate_note: null, ate_kcal: null } : patch
          const { error } = await c.db.from('plan_items').update(p).eq('id', r.id)
          if (error) return { saved: false, error: error.message }
        }
      }
      c.changed = true
      return { saved: true }
    },
  },
  {
    def: {
      name: 'log_weight', description: "Record the person's weight in kg for a day (default today).",
      input_schema: { type: 'object', required: ['kg'], properties: { kg: { type: 'number', minimum: 25, maximum: 350 }, day: { type: 'string' } } },
    },
    async run(c, i) {
      const kg = Math.round(Number(i.kg) * 10) / 10
      if (!(kg >= 25 && kg <= 350)) return { saved: false, error: 'Weight should be between 25 and 350 kg.' }
      const day = isDay(i.day) && String(i.day) <= c.today ? String(i.day) : c.today
      const { error } = await c.db.from('weights').upsert({ user_id: c.uid, day, kg }, { onConflict: 'user_id,day' })
      if (error) return { saved: false, error: error.message }
      c.profile.weight_kg = kg
      c.changed = true
      return { saved: true, day, kg, bmi: bmi(c.profile.height_cm, kg) }
    },
  },
  {
    def: {
      name: 'update_preferences', description: "Change the person's saved preferences, only when they ask.",
      input_schema: {
        type: 'object', properties: {
          diet: { type: 'string', enum: ['none', 'vegetarian', 'vegan', 'pescatarian', 'halal', 'no_pork'] },
          allergies: { type: 'array', items: { type: 'string', enum: ['nuts', 'dairy', 'gluten', 'egg', 'fish', 'shellfish', 'soy', 'sesame'] } },
          goals: { type: 'array', items: { type: 'string', enum: GOALS.map((g) => g.id) } },
          daily_kcal: { type: 'integer', minimum: 1200, maximum: 5000 },
          meals: { type: 'array', items: { type: 'string', enum: MEALS } },
          notes: { type: 'string', description: 'Likes and dislikes to remember, short' },
          sex: { type: 'string', enum: ['female', 'male'] }, birth_year: { type: 'integer' }, height_cm: { type: 'number' },
          target_weight_kg: { type: 'number' }, activity: { type: 'string', enum: ['sedentary', 'light', 'moderate', 'active', 'very_active'] },
        },
      },
    },
    async run(c, i) {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
      for (const k of ['diet', 'allergies', 'goals', 'meals'] as const) if (i[k] !== undefined) patch[k] = i[k]
      if (Number(i.daily_kcal) >= 1200) patch.daily_kcal = Math.min(5000, Math.round(Number(i.daily_kcal)))
      if (typeof i.notes === 'string') patch.notes = i.notes.slice(0, 500)
      for (const k of ['sex', 'activity'] as const) if (typeof i[k] === 'string') patch[k] = i[k]
      for (const k of ['birth_year', 'height_cm', 'target_weight_kg'] as const) if (Number.isFinite(Number(i[k])) && i[k] !== undefined) patch[k] = Number(i[k])
      const problem = bodyProblem({ ...c.profile, ...patch } as Partial<Body>)
      if (problem) return { saved: false, error: problem }
      const { error } = await c.db.from('profiles').update(patch).eq('id', c.uid)
      if (error) return { saved: false, error: error.message }
      Object.assign(c.profile, patch)
      c.changed = true
      return { saved: true }
    },
  },
  {
    def: {
      name: 'talk_to_human', description: 'Hand this conversation to a CDM support person. Call this when the person clearly asks for a human, or the problem is a payment issue, a bug, a complaint, or a food-safety concern you cannot confidently resolve. A short reason, for the person picking this up.',
      input_schema: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', description: 'One short sentence: why a human is needed' } } },
    },
    async run(_c, i) {
      return { requested: true, reason: typeof i.reason === 'string' ? i.reason.slice(0, 200) : '' }
    },
  },
]

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  try {
    const body = await req.json().catch(() => ({}))
    const url = Deno.env.get('SUPABASE_URL')!
    const db = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } }, auth: { persistSession: false } })
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const { data: { user } } = await db.auth.getUser()
    if (!user) return json({ error: 'Please sign in again.' }, 401)

    // handoff/poll/send never touch the AI, the AI on/off switch, or the daily-question gate --
    // someone already talking to a person (or starting that conversation) shouldn't be blocked by any of it.
    const action = typeof body.action === 'string' ? body.action : 'ask'
    if (action === 'poll') {
      const sessionId = String(body.session_id ?? '')
      if (!sessionId) return json({ error: 'Missing session.' }, 400)
      const { data, error } = await admin.rpc('chat_poll', { p_user: user.id, p_session: sessionId, p_after_id: Number(body.after_id) || 0 })
      if (error) return json({ error: 'That chat could not be found.' }, 404)
      return json(data)
    }
    if (action === 'send') {
      const sessionId = String(body.session_id ?? '')
      const text = String(body.body ?? '').trim().slice(0, 4000)
      if (!sessionId || !text) return json({ error: 'Nothing to send.' }, 400)
      const { error } = await admin.rpc('chat_add_message', { p_session: sessionId, p_sender: 'customer', p_body: text })
      if (error) return json({ error: /ended/i.test(error.message) ? error.message : 'Could not send just now.' }, 400)
      return json({ ok: true })
    }
    if (action === 'handoff') {
      const history = cleanHistory(body.messages)
      const page = typeof body.page === 'string' ? body.page.slice(0, 200) : null
      const { data: sessionId, error } = await admin.rpc('chat_start_session', {
        p_user: user.id, p_page: page, p_reason: 'Asked for a person',
        p_history: history.map((m) => ({ role: m.role, content: m.content })),
      })
      if (error) return json({ error: 'Could not reach our team just now. Please try WhatsApp instead.' }, 400)
      const { data: prof } = await db.from('profiles').select('display_name').eq('id', user.id).maybeSingle()
      await alertHandoff({ person: prof?.display_name || user.email || 'A customer', reason: 'Asked for a person', sessionId })
      return json({ session_id: sessionId, escalated: true, reply: "I've let our team know. Someone will join this chat shortly -- you can keep typing here." })
    }

    if (await aiOff('cdmfood')) return aiOffResponse(cors)
    if (!KEY) return json({ error: 'Ask AI is not set up yet.' })
    const { data: sw } = await admin.from('settings').select('ai_enabled').maybeSingle()
    if (sw && sw.ai_enabled === false) return json({ error: 'AI help is paused for a short while. Please try again later.' })
    const history = cleanHistory(body.messages)
    if (!history.length) return json({ error: 'Type a question first.' }, 400)

    const { data: gate, error: gateErr } = await admin.rpc('ai_take_question', { p_user: user.id })
    if (gateErr) throw new Error(gateErr.message)
    const g = gate?.[0]
    if (!g?.allowed) {
      return json({ limited: true, premium: !!g?.premium, error: g?.premium ? `You have used today's ${g.daily_limit} questions. Ask AI resets tomorrow.` : `You have used today's ${g?.daily_limit ?? 3} free questions. Go Premium for more, or come back tomorrow.` })
    }

    const { data: prof } = await db.from('profiles').select('country_code, diet, allergies, goals, daily_kcal, meals, household, notes, sex, birth_year, height_cm, weight_kg, target_weight_kg, activity, language').eq('id', user.id).maybeSingle()
    const today = isDay(body.today) ? body.today : new Date().toISOString().slice(0, 10)
    const ctx: Ctx = {
      db, uid: user.id, today, changed: false, premium: !!g.premium, recipe: null,
      profile: { country_code: prof?.country_code ?? null, diet: prof?.diet ?? 'none', allergies: prof?.allergies ?? [], goals: prof?.goals ?? [], daily_kcal: prof?.daily_kcal ?? null, meals: (prof?.meals ?? ['breakfast', 'lunch', 'dinner']) as Meal[], household: prof?.household ?? 1, notes: prof?.notes ?? null,
        sex: prof?.sex ?? null, birth_year: prof?.birth_year ?? null, height_cm: num(prof?.height_cm), weight_kg: num(prof?.weight_kg), target_weight_kg: num(prof?.target_weight_kg), activity: prof?.activity ?? null,
        language: isLang(body.lang) ? body.lang : isLang(prof?.language) ? prof!.language : 'en' },
    }
    const week = isDay(body.week_start) ? body.week_start : today
    const about = `About this conversation:\n- Today: ${today}\n- Week on screen: ${week} to ${addDays(week, 6)}\n- Country: ${ctx.profile.country_code ?? 'not chosen'}\n- Diet: ${ctx.profile.diet}; allergies: ${ctx.profile.allergies.join(', ') || 'none'}; goals: ${ctx.profile.goals.join(', ') || 'none'}; target ${dailyTarget(ctx.profile)} kcal a day\n- App language: ${langLabel(ctx.profile.language)}${ctx.profile.weight_kg ? `\n- Weight ${ctx.profile.weight_kg} kg${ctx.profile.target_weight_kg ? `, target ${ctx.profile.target_weight_kg} kg` : ''}` : ''}`

    // deno-lint-ignore no-explicit-any
    const messages: any[] = history.map((m) => ({ role: m.role, content: m.content }))
    let inTok = 0, outTok = 0, reply = ''
    for (let round = 0; round < 8; round++) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: [{ type: 'text', text: RULES, cache_control: { type: 'ephemeral' } }, { type: 'text', text: about }], tools: TOOLS.map((t) => t.def), messages }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j?.error?.message ?? `AI error ${r.status}`)
      inTok += (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0) + (j.usage?.cache_creation_input_tokens ?? 0)
      outTok += j.usage?.output_tokens ?? 0
      const blocks = j.content ?? []
      reply = blocks.filter((b: { type: string }) => b.type === 'text').map((b: { text: string }) => b.text).join('\n').trim()
      const calls = blocks.filter((b: { type: string }) => b.type === 'tool_use')
      if (j.stop_reason !== 'tool_use' || !calls.length) break

      // deno-lint-ignore no-explicit-any
      const handoffCall = calls.find((c: any) => c.name === 'talk_to_human')
      if (handoffCall) {
        const reason = String((handoffCall.input as { reason?: unknown })?.reason ?? '').slice(0, 200) || 'The AI judged a human was needed'
        const { data: sessionId, error: hErr } = await admin.rpc('chat_start_session', {
          p_user: user.id, p_page: null, p_reason: reason,
          p_history: history.map((m) => ({ role: m.role, content: m.content })),
        })
        if (!hErr) {
          await admin.rpc('ai_add_tokens', { p_user: user.id, p_in: inTok, p_out: outTok })
          const { data: prof2 } = await db.from('profiles').select('display_name').eq('id', user.id).maybeSingle()
          await alertHandoff({ person: prof2?.display_name || user.email || 'A customer', reason, sessionId })
          return json({
            reply: reply || "I've let our team know. Someone will join this chat shortly -- you can keep typing here.",
            used_today: g.used_today, daily_limit: g.daily_limit, premium: g.premium, session_id: sessionId, escalated: true,
          })
        }
        // Could not start the handoff (rare) -- fall through and answer normally rather than leave the person stuck.
      }

      messages.push({ role: 'assistant', content: blocks })
      const results = []
      for (const call of calls) {
        const t = TOOLS.find((x) => x.def.name === call.name)
        let out: string
        try { out = t ? capJson(await t.run(ctx, (call.input ?? {}) as Record<string, unknown>)) : capJson({ error: 'Unknown tool' }) } catch (e) { out = capJson({ error: (e as Error).message.slice(0, 200) }) }
        results.push({ type: 'tool_result', tool_use_id: call.id, content: out })
      }
      messages.push({ role: 'user', content: results })
    }
    await admin.rpc('ai_add_tokens', { p_user: user.id, p_in: inTok, p_out: outTok })
    if (!reply) reply = ctx.changed ? 'Done. Your plan is updated.' : 'Sorry, I could not answer that. Try asking in a different way.'
    return json({ reply, changed: ctx.changed, recipe: ctx.recipe, used_today: g.used_today, daily_limit: g.daily_limit, premium: g.premium })
  } catch (e) {
    console.error('food-ai', (e as Error).message)
    return json({ error: 'Ask AI could not answer just now. Please try again in a moment.' })
  }
})
