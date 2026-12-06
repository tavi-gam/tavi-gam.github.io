// ai.ts — grounded Gemini answer for free-text questions.
// Answers ONLY from the facts we pass in. If it can't, returns null -> hand to human.
// Key is server-side only (GEMINI_KEY). Never shipped to the browser/app.
const MODEL = 'gemini-2.0-flash';

export interface AiFacts { business: string; faqs?: string[]; product?: { name: string; price: number | null } | null; }

export async function aiAnswer(key: string, question: string, facts: AiFacts): Promise<string | null> {
  if (!key) return null;
  const ctx = [
    facts.business,
    facts.product ? `מוצר רלוונטי: ${facts.product.name}${facts.product.price != null ? ` — הכי זול ${facts.product.price}₪` : ' — אין מחיר במאגר'}.` : '',
    facts.faqs?.length ? 'שאלות נפוצות:\n' + facts.faqs.map(f => '• ' + f).join('\n') : '',
  ].filter(Boolean).join('\n');

  const prompt = `את/ה עוזר/ת תמיכה של אפליקציית "תביא גם" (רשימת קניות משפחתית + השוואת מחירים בין רשתות).
ענה/י בעברית, קצר (עד 3 משפטים), חם ועובדתי.
השתמש/י אך ורק במידע הבא. אם התשובה לא נמצאת בו — אל תמציא/י; החזר/י בדיוק את המילה NO_ANSWER.
--- מידע ---
${ctx}
--- שאלת המשתמש ---
${question}`;

  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, maxOutputTokens: 200 } }),
    });
    if (!r.ok) return null;
    const j: any = await r.json();
    const txt = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    if (!txt || /NO_ANSWER/.test(txt)) return null;
    return txt;
  } catch { return null; }
}
