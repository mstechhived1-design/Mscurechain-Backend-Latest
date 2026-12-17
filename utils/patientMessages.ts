/**
 * Patient-facing server messages in English, Telugu and Hindi.
 * The patient app sends its chosen language as Accept-Language (en | te | hi).
 * Plain, everyday words. Telugu and Hindi should be read by a native speaker before release.
 */
import type { Request } from "express";

export type PatientLang = "en" | "te" | "hi";

/** Language from the request (the app sends just "te", "hi" or "en"). Anything else → English. */
export const reqLang = (req: Request | any): PatientLang => {
  const raw = String(req?.headers?.["accept-language"] || "").toLowerCase().trim();
  if (raw.startsWith("te")) return "te";
  if (raw.startsWith("hi")) return "hi";
  return "en";
};

const M = {
  notFound: { en: "Visit not found.", te: "అపాయింట్‌మెంట్ కనబడలేదు.", hi: "अपॉइंटमेंट नहीं मिला." },
  alreadyCancelled: {
    en: "This visit is already cancelled.",
    te: "ఈ అపాయింట్‌మెంట్ ఇప్పటికే రద్దు అయింది.",
    hi: "यह अपॉइंटमेंट पहले ही रद्द हो चुका है.",
  },
  startedOrDone: {
    en: "This visit has already started or finished, so it can’t be cancelled.",
    te: "ఈ అపాయింట్‌మెంట్ ఇప్పటికే మొదలైంది లేదా పూర్తయింది, కాబట్టి రద్దు చేయలేము.",
    hi: "यह अपॉइंटमेंट शुरू हो चुका है या पूरा हो गया है, इसलिए रद्द नहीं हो सकता.",
  },
  timePassed: {
    en: "This visit’s time has passed, so it can’t be cancelled.",
    te: "ఈ అపాయింట్‌మెంట్ సమయం దాటిపోయింది, కాబట్టి రద్దు చేయలేము.",
    hi: "इस अपॉइंटमेंट का समय निकल चुका है, इसलिए रद्द नहीं हो सकता.",
  },
  cantCancel: { en: "This visit can’t be cancelled.", te: "ఈ అపాయింట్‌మెంట్‌ను రద్దు చేయలేము.", hi: "यह अपॉइंटमेंट रद्द नहीं हो सकता." },
  justChanged: {
    en: "This visit was just changed. Please refresh and try again.",
    te: "ఈ అపాయింట్‌మెంట్ ఇప్పుడే మారింది. ఒకసారి రిఫ్రెష్ చేసి మళ్ళీ ప్రయత్నించండి.",
    hi: "यह अपॉइंटमेंट अभी बदला गया है. रिफ़्रेश करके फिर कोशिश करें.",
  },
  nothingPaid: {
    en: "Nothing was paid online for this visit, so there’s nothing to refund.",
    te: "ఈ అపాయింట్‌మెంట్‌కు ఆన్‌లైన్‌లో డబ్బు కట్టలేదు, కాబట్టి రిఫండ్ ఏమీ లేదు.",
    hi: "इस अपॉइंटमेंट के लिए ऑनलाइन कोई पैसा नहीं दिया गया, इसलिए रिफंड कुछ नहीं है.",
  },
  fullRefund: {
    en: "You’ll get a full refund of {amt} to the account you paid from.",
    te: "మీరు డబ్బు కట్టిన అకౌంట్‌కే {amt} పూర్తిగా తిరిగి వస్తుంది.",
    hi: "आपने जिस खाते से पैसे दिए थे, उसी में पूरे {amt} वापस आएँगे.",
  },
  hospitalFullRefund: {
    en: "The patient gets a full refund of {amt}.",
    te: "పేషెంట్‌కు {amt} పూర్తిగా తిరిగి వస్తుంది.",
    hi: "मरीज़ को पूरे {amt} वापस मिलेंगे.",
  },
  noRefundLate: {
    en: "Your visit is less than {h} hours away, so the {amt} you paid can’t be refunded. You can still cancel to free the slot for someone else.",
    te: "మీ అపాయింట్‌మెంట్‌కు {h} గంటల కంటే తక్కువ సమయం ఉంది, కాబట్టి మీరు కట్టిన {amt} తిరిగి రాదు. అయినా రద్దు చేస్తే ఆ సమయం వేరొకరికి దొరుకుతుంది.",
    hi: "आपके अपॉइंटमेंट में {h} घंटे से कम समय बचा है, इसलिए दिए गए {amt} वापस नहीं होंगे. फिर भी रद्द करें तो यह समय किसी और को मिल जाएगा.",
  },
  cancelledOk: { en: "Your visit is cancelled.", te: "మీ అపాయింట్‌మెంట్ రద్దు అయింది.", hi: "आपका अपॉइंटमेंट रद्द हो गया है." },
  cancelFailed: {
    en: "Couldn’t cancel this visit. Please try again.",
    te: "అపాయింట్‌మెంట్ రద్దు కాలేదు. దయచేసి మళ్ళీ ప్రయత్నించండి.",
    hi: "अपॉइंटमेंट रद्द नहीं हो पाया. कृपया फिर कोशिश करें.",
  },
  checkFailed: {
    en: "Couldn’t check this visit. Please try again.",
    te: "ఈ అపాయింట్‌మెంట్ వివరాలు చూడలేకపోయాం. దయచేసి మళ్ళీ ప్రయత్నించండి.",
    hi: "अपॉइंटमेंट की जानकारी नहीं मिल पाई. कृपया फिर कोशिश करें.",
  },
  patientsOnlyCancel: {
    en: "Patients can only cancel a visit.",
    te: "పేషెంట్లు అపాయింట్‌మెంట్‌ను రద్దు మాత్రమే చేయగలరు.",
    hi: "मरीज़ केवल अपॉइंटमेंट रद्द कर सकते हैं.",
  },

  // Refund status, shown on Bills and the visit sheet
  refundedLabel: { en: "Refunded", te: "రిఫండ్ అయింది", hi: "रिफंड हो गया" },
  refundedDetail: {
    en: "{amt} sent back to the account you paid from. Banks usually take 5–7 working days to show it.",
    te: "{amt} మీరు కట్టిన అకౌంట్‌కు తిరిగి పంపాం. బ్యాంకులో కనిపించడానికి సాధారణంగా 5–7 పని దినాలు పడుతుంది.",
    hi: "{amt} आपके उसी खाते में वापस भेज दिए गए हैं. बैंक में दिखने में आमतौर पर 5–7 कामकाजी दिन लगते हैं.",
  },
  pendingLabel: { en: "Refund started", te: "రిఫండ్ మొదలైంది", hi: "रिफंड शुरू हो गया" },
  pendingDetail: {
    en: "{amt} is on its way back. Banks usually take 5–7 working days.",
    te: "{amt} తిరిగి వస్తోంది. బ్యాంకులో కనిపించడానికి సాధారణంగా 5–7 పని దినాలు పడుతుంది.",
    hi: "{amt} वापस आ रहे हैं. बैंक में दिखने में आमतौर पर 5–7 कामकाजी दिन लगते हैं.",
  },
  releasedLabel: { en: "Payment released", te: "డబ్బు విడుదలైంది", hi: "पैसा रिलीज़ हो गया" },
  releasedDetail: {
    en: "The {amt} was never taken from your account; your bank releases the hold.",
    te: "{amt} మీ అకౌంట్ నుంచి కట్ కాలేదు; బ్యాంకు ఆ హోల్డ్‌ను తీసేస్తుంది.",
    hi: "{amt} आपके खाते से कटे ही नहीं थे; बैंक होल्ड हटा देगा.",
  },
  failedLabel: { en: "Refund delayed", te: "రిఫండ్ ఆలస్యమైంది", hi: "रिफंड में देरी" },
  failedDetail: {
    en: "We’re retrying your {amt} refund. The hospital has been told.",
    te: "మీ {amt} రిఫండ్‌ను మళ్ళీ ప్రయత్నిస్తున్నాం. హాస్పిటల్‌కు తెలియజేశాం.",
    hi: "आपके {amt} रिफंड की फिर से कोशिश कर रहे हैं. अस्पताल को बता दिया गया है.",
  },
  noRefundLabel: { en: "No refund", te: "రిఫండ్ లేదు", hi: "रिफंड नहीं" },
  noRefundDetail: {
    en: "Cancelled less than {h} hours before the visit.",
    te: "అపాయింట్‌మెంట్‌కు {h} గంటల లోపే రద్దు చేశారు.",
    hi: "अपॉइंटमेंट से {h} घंटे से कम पहले रद्द किया गया.",
  },
} as const;

export type MsgKey = keyof typeof M;

/** Message in the patient's language, with {placeholders} filled in. */
export const pm = (lang: PatientLang, key: MsgKey, vars: Record<string, string | number> = {}) =>
  String(M[key][lang] || M[key].en).replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : String(vars[k])));
