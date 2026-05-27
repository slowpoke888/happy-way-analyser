exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  const SHOPIFY_STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
  const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

  if (!ANTHROPIC_API_KEY) {
    return { statusCode: 500, body: JSON.stringify({ error: 'ANTHROPIC_API_KEY is not configured.' }) };
  }
  if (!SHOPIFY_STORE_DOMAIN || !SHOPIFY_ACCESS_TOKEN) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'Shopify credentials not configured. Add SHOPIFY_STORE_DOMAIN and SHOPIFY_ACCESS_TOKEN to Netlify environment variables.' })
    };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON body.' }) };
  }

  const { period = 30, sessions = null, context = '' } = body;
  const days = Math.min(Math.max(parseInt(period) || 30, 7), 90);

  try {
    const endDate = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const orders = await fetchOrders(
      SHOPIFY_STORE_DOMAIN,
      SHOPIFY_ACCESS_TOKEN,
      startDate.toISOString(),
      endDate.toISOString()
    );

    const metrics = aggregateMetrics(orders, sessions);
    const prompt = buildPrompt(metrics, days, context);

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 2000,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    const claudeData = await claudeRes.json();
    if (!claudeRes.ok) {
      throw new Error(claudeData.error?.message || 'Claude API error');
    }

    const analysis = claudeData.content?.find(b => b.type === 'text')?.text || '';

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metrics, analysis })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

async function fetchOrders(domain, token, startStr, endStr) {
  const allOrders = [];
  const MAX_PAGES = 4;
  let page = 0;
  let nextUrl = `https://${domain}/admin/api/2024-10/orders.json?` + new URLSearchParams({
    status: 'any',
    financial_status: 'paid',
    created_at_min: startStr,
    created_at_max: endStr,
    limit: '250',
    fields: 'id,total_price,total_discounts,line_items,customer,created_at,discount_codes'
  });

  while (nextUrl && page < MAX_PAGES) {
    const res = await fetch(nextUrl, {
      headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shopify API ${res.status}: ${text.slice(0, 200)}`);
    }

    const data = await res.json();
    allOrders.push(...(data.orders || []));
    page++;

    const link = res.headers.get('Link') || '';
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    nextUrl = m ? m[1] : null;
  }

  return allOrders;
}

function aggregateMetrics(orders, sessionsInput) {
  const n = orders.length;
  const sessions = sessionsInput ? parseInt(sessionsInput) : null;

  if (n === 0) {
    return {
      totalOrders: 0, totalRevenue: 0, aov: 0, avgItems: 0,
      newCustomerRate: 0, discountRate: 0, avgDiscount: 0, multiItemRate: 0,
      buckets: { u50: 0, b50_100: 0, b100_150: 0, o150: 0 },
      topRevenue: [], topUnits: [], sessions, convRate: null
    };
  }

  let totalRevenue = 0, totalItems = 0, newCustomers = 0;
  let discounted = 0, totalDiscountAmt = 0, multiItem = 0;
  const productRevenue = {}, productUnits = {};
  const buckets = { u50: 0, b50_100: 0, b100_150: 0, o150: 0 };

  for (const order of orders) {
    const price = parseFloat(order.total_price || 0);
    totalRevenue += price;

    if (price < 50) buckets.u50++;
    else if (price < 100) buckets.b50_100++;
    else if (price < 150) buckets.b100_150++;
    else buckets.o150++;

    const discount = parseFloat(order.total_discounts || 0);
    if (discount > 0 || (order.discount_codes && order.discount_codes.length > 0)) {
      discounted++;
      totalDiscountAmt += discount;
    }

    let orderQty = 0;
    for (const li of order.line_items || []) {
      const qty = li.quantity || 1;
      orderQty += qty;
      const title = (li.title || 'Unknown').trim();
      const rev = parseFloat(li.price || 0) * qty;
      productRevenue[title] = (productRevenue[title] || 0) + rev;
      productUnits[title] = (productUnits[title] || 0) + qty;
    }
    totalItems += orderQty;
    if (orderQty > 1) multiItem++;

    if (order.customer?.orders_count === 1) newCustomers++;
  }

  const aov = totalRevenue / n;
  const avgDiscount = discounted > 0 ? totalDiscountAmt / discounted : 0;

  const topRevenue = Object.entries(productRevenue)
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, rev]) => ({ name, revenue: Math.round(rev), units: productUnits[name] || 0 }));

  const topUnits = Object.entries(productUnits)
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, units]) => ({ name, units, revenue: Math.round(productRevenue[name] || 0) }));

  const convRate = sessions ? Math.round(n / sessions * 10000) / 100 : null;

  return {
    totalOrders: n,
    totalRevenue: Math.round(totalRevenue),
    aov: Math.round(aov * 100) / 100,
    avgItems: Math.round(totalItems / n * 100) / 100,
    newCustomerRate: Math.round(newCustomers / n * 1000) / 10,
    discountRate: Math.round(discounted / n * 1000) / 10,
    avgDiscount: Math.round(avgDiscount * 100) / 100,
    multiItemRate: Math.round(multiItem / n * 1000) / 10,
    buckets,
    topRevenue,
    topUnits,
    sessions,
    convRate,
    truncated: orders.length === 1000
  };
}

function buildPrompt(m, period, context) {
  const pct = k => m.totalOrders > 0 ? Math.round(m.buckets[k] / m.totalOrders * 100) : 0;

  const topRevStr = m.topRevenue.map((p, i) =>
    `  ${i + 1}. ${p.name}: $${p.revenue.toLocaleString()} AUD (${p.units} units)`
  ).join('\n');

  const topUnitStr = m.topUnits.map((p, i) =>
    `  ${i + 1}. ${p.name}: ${p.units} units ($${p.revenue.toLocaleString()} revenue)`
  ).join('\n');

  const funnelSection = m.sessions
    ? `CONVERSION FUNNEL:\n  Sessions: ${m.sessions.toLocaleString()}\n  Orders: ${m.totalOrders.toLocaleString()}\n  Store conversion rate: ${m.convRate}%\n  Benchmark: 2.5-4% for supplement DTC brands`
    : `SESSIONS: Not provided. Assess conversion health from order frequency, discount dependency, and repeat purchase signals instead.`;

  return `You are a senior CRO (Conversion Rate Optimization) strategist for Happy Way, an Australian all-natural health supplement brand. Happy Way sells protein powders, superfoods, collagen, electrolytes, and wellness products direct-to-consumer online. The core customer is a health-conscious woman aged 25-45. The brand is premium positioned and approaching its 11th year.

Here is the store performance data for the last ${period} days:

${funnelSection}

ORDER PERFORMANCE:
  Total Orders: ${m.totalOrders.toLocaleString()}
  Total Revenue: $${m.totalRevenue.toLocaleString()} AUD
  Average Order Value: $${m.aov}
  Average Items per Order: ${m.avgItems}
  New Customer Rate: ${m.newCustomerRate}%
  Orders with Discounts Applied: ${m.discountRate}% (avg discount $${m.avgDiscount})
  Multi-item Order Rate: ${m.multiItemRate}%

ORDER VALUE DISTRIBUTION:
  Under $50: ${m.buckets.u50} orders (${pct('u50')}%)
  $50-$100: ${m.buckets.b50_100} orders (${pct('b50_100')}%)
  $100-$150: ${m.buckets.b100_150} orders (${pct('b100_150')}%)
  Over $150: ${m.buckets.o150} orders (${pct('o150')}%)

TOP 10 PRODUCTS BY REVENUE:
${topRevStr || '  No product data'}

TOP 10 PRODUCTS BY UNITS SOLD:
${topUnitStr || '  No product data'}

ADDITIONAL CONTEXT:
${context || 'None provided'}

HAPPY WAY BENCHMARKS:
  AOV target: $95 AUD (typical healthy range $85-$115)
  Conversion rate target: 3-4% (supplement DTC category average)
  New customer rate healthy range: 40-55%
  Multi-item order rate healthy range: 35-50%
  Discount dependency concern threshold: >40% of orders

YOUR TASK:
Write a focused CRO analysis with specific, actionable recommendations. Use this structure:

## Store Health Snapshot
2-3 sentences summarising the store's CRO health. Compare key metrics to benchmarks. Be direct about what is healthy and what needs work.

## AOV Optimisation Opportunities
Based on the order value distribution and product mix, identify 2-3 specific tactics to increase AOV. Reference specific products by name. Include realistic mechanics (bundle thresholds, upsells, minimum spend incentives). State expected impact in dollar terms.

## Conversion Funnel Analysis
${m.sessions ? 'Assess the conversion rate against the 3-4% benchmark. Diagnose what the rate signals about traffic quality, product-market fit, or checkout friction. Identify the most likely drop-off point and the highest-leverage fix.' : 'Sessions data was not provided. Analyse discount dependency, repeat purchase signals, and order velocity to assess conversion health. Note what data would help sharpen this analysis.'}

## Top 3 Priority Actions
Numbered list. Each action must include:
- The specific change to make
- The metric it directly improves
- Why it is the right move for Happy Way specifically (reference a number from the data)

FORMAT RULES:
- No em dashes. Use commas or parentheses.
- Plain, direct Australian business English.
- Every recommendation must cite a specific number from the data.
- Keep total output under 650 words.
- Do not begin any sentence with "Overall" or "In summary."`;
}
