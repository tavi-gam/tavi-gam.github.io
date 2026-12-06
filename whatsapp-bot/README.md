# תביא גם — WhatsApp bot

שרת Node שמריץ בוט תמיכה בוואטסאפ, מחובר ל-CRM/מסד הנתונים של תביא גם (Supabase).
כולל מצבי שיחה AUTO / MANUAL / PAUSED, השתלטות אנושית (הבוט משתתק), ו-dedup הודעות.

## ⚠️ לפני הכול — חשוב לדעת
- השרת משתמש ב-**whatsapp-web.js** (לא-רשמי, מבוסס WhatsApp Web + QR). **מנוגד לתנאי השימוש של WhatsApp וקיים סיכון חסימת מספר.** זו בחירה מדעת שלך.
- נדרש **שרת שרץ תמיד** (Render / Railway / VPS). לא יעבוד על GitHub Pages / Supabase בלבד.
- בהמשך מומלץ לעבור ל-WhatsApp Cloud API הרשמי (בלי QR, בלי סיכון חסימה).

## 1. מסד נתונים
הרץ ב-Supabase SQL Editor פעם אחת:
```
sql/bot_schema.sql
```
(כל השינויים תוספתיים: טבלאות whatsapp_* + RPCs. אין DROP/DELETE.)

## 2. הגדרה
```bash
npm install
cp .env.example .env
# מלא ב-.env:
#   ADMIN_PASS  = סיסמת הסופר-אדמין (חובה)
#   GEMINI_KEY  = מפתח Gemini לתשובות חופשיות חכמות (אם ריק — תפריטים בלבד)
# שאר הערכים כבר ממולאים.
```
מפתח Gemini: https://aistudio.google.com/apikey — צור מפתח והדבק ל-GEMINI_KEY.

## 3. הרצה
```bash
npm run dev      # פיתוח (tsx)
# או לפרודקשן:
npm run build && npm start
```
בהרצה הראשונה יודפס QR במסוף. בטלפון: **WhatsApp ← מכשירים מקושרים ← קישור מכשיר** ← סרוק.
ההתחברות נשמרת מקומית (LocalAuth), אין צורך לסרוק שוב בכל הפעלה.

## 4. פריסה ל-Render (מומלץ)
1. דחוף את התיקייה הזו ל-GitHub (ריפו פרטי).
2. Render → **New → Background Worker** (לא Web Service — אין פורט HTTP), חבר את הריפו.
3. **Build Command:** `npm install && npm run build`
4. **Start Command:** `npm start`
5. **Environment** → הוסף: `SB_URL`, `SB_KEY`, `ADMIN_PASS`, `SITE_BASE`, `GEMINI_KEY`.
6. **Disks** → הוסף דיסק קבוע ממופה ל-`/opt/render/project/src/.wwebjs_auth` (שמירת ההתחברות, בלי לסרוק QR כל דיפלוי).
7. Deploy → פתח **Logs** → בהרצה הראשונה יופיע QR → סרוק מהטלפון (WhatsApp ← מכשירים מקושרים).
> Railway דומה: New Project → Deploy from Repo, אותם Build/Start, אותם משתני סביבה, Volume ל-`.wwebjs_auth`.

## קבצים
| קובץ | תפקיד |
|---|---|
| `server.ts` | חיבור הכול: env → Lookups → Store → ConvoStore → WhatsApp + dedup |
| `botPipeline.ts` | `processWhatsAppBotEvent` — מריץ ניתוב, מחזיר reply/null + דגל השתקה |
| `botRouting.ts` | תפריטים/לוגיקת שיחה (עברית) |
| `botSync.ts` | סנכרון אירוע → פעולות באפליקציה (idempotent) |
| `botEvents.ts` | טיפוסים + מיפוי פעולות לישויות תביא גם |
| `controlStoreAdapter.ts` | Lookups + Store אמיתיים מול ה-RPCs |
| `waConnector.ts` | חיבור whatsapp-web.js (QR, שליחה/קבלה) |
| `ai.ts` | תשובות חופשיות עם Gemini — מעוגן, עונה רק ממידע תביא גם |
| `sql/bot_schema.sql` | טבלאות + RPCs (להריץ ב-Supabase) |

## אבטחה
- `ADMIN_PASS` הוא סוד שרת בלבד — לעולם לא נשלח לדפדפן/אפליקציה.
- כל הגישה למסד עוברת דרך RPCs עם `super_ok(pass)`, RLS פעיל ללא policies.
- הבוט עונה רק כש-`botSuppressedByHumanMode === false` (כלומר מצב AUTO). נציג אנושי שמשתלט → PAUSED → הבוט שותק.
