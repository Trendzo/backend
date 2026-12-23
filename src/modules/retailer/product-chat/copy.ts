/**
 * Everything the assistant says. Questions and acknowledgements are fixed templates per
 * language (English, Hindi in Devanagari, Hinglish in Roman script) rather than model output:
 * the conversation stays fast, free and predictable, and a wrong word can't creep into a
 * question about price or stock. Facts quoted in a reply (a name, a price) are the saved
 * English product data.
 */
import type { GuideField, ReplyLanguage } from './types.js';

type Lines = Record<ReplyLanguage, string>;

const QUESTIONS: Record<Exclude<GuideField, 'review'>, Lines> = {
  photos: {
    en: 'Send photos of your product, or just tell me about it. Either order works.',
    hi: 'अपने प्रोडक्ट की फोटो भेजिए, या बस उसके बारे में बताइए। जिस क्रम में चाहें।',
    hinglish: 'Apne product ki photos bhejiye, ya bas uske baare mein bataiye. Jis order mein chahein.',
  },
  detected: {
    en: 'I looked at your photos and filled in what I could. Please check it.',
    hi: 'मैंने आपकी फोटो देखकर जितना हो सका भर दिया है। कृपया जाँच लीजिए।',
    hinglish: 'Maine aapki photos dekhkar jitna ho saka bhar diya hai. Kripya check kar lijiye.',
  },
  category: {
    en: 'Which category does it belong to?',
    hi: 'यह किस कैटेगरी का प्रोडक्ट है?',
    hinglish: 'Yeh kis category ka product hai?',
  },
  gender: {
    en: 'Who is it for?',
    hi: 'यह किसके लिए है?',
    hinglish: 'Yeh kiske liye hai?',
  },
  name: {
    en: 'What is the product name?',
    hi: 'प्रोडक्ट का नाम क्या है?',
    hinglish: 'Product ka naam kya hai?',
  },
  description: {
    en: 'Please send a short description of the product.',
    hi: 'कृपया प्रोडक्ट का छोटा विवरण भेजिए।',
    hinglish: 'Product ka chhota description bhejiye.',
  },
  copy: {
    en: 'I drafted the name and description from your photo. Do they look right?',
    hi: 'मैंने आपकी फोटो से नाम और विवरण तैयार किया है। क्या यह सही है?',
    hinglish: 'Maine aapki photo se naam aur description banaya hai. Kya yeh sahi hai?',
  },
  structure: {
    en: 'Does it come in one colour and size, or in several?',
    hi: 'यह एक ही रंग और साइज़ में है या कई में?',
    hinglish: 'Yeh ek hi colour aur size mein hai ya kai mein?',
  },
  colors: {
    en: 'Which colours do you have? Send them all, or tap the ones I spotted.',
    hi: 'आपके पास कौन-कौन से रंग हैं? सब लिख दीजिए, या मेरे सुझाए रंग चुनिए।',
    hinglish: 'Aapke paas kaun-kaun se colours hain? Sab likh dijiye, ya mere suggest kiye colours chuniye.',
  },
  sizes: {
    en: 'Which sizes are available?',
    hi: 'कौन-कौन से साइज़ उपलब्ध हैं?',
    hinglish: 'Kaun-kaun se sizes available hain?',
  },
  variantGrid: {
    en: 'Last part, which a photo cannot show: set the colours and sizes it comes in, then the price and stock.',
    hi: 'आखिरी हिस्सा, जो फोटो में नहीं दिखता: कौन-से रंग और साइज़ हैं, फिर कीमत और स्टॉक चुनिए।',
    hinglish: 'Aakhri hissa, jo photo mein nahi dikhta: kaun se colours aur sizes hain, phir price aur stock set kijiye.',
  },
  live: {
    en: 'Anything else to change? Your edits wait here until you tap Update live product.',
    hi: 'और कुछ बदलना है? आपके बदलाव यहीं रुके रहेंगे, जब तक आप Update live product नहीं दबाते।',
    hinglish: 'Aur kuch badalna hai? Aapke changes yahin ruke rahenge, jab tak aap Update live product nahi dabate.',
  },
  price: {
    en: 'What is the selling price in rupees?',
    hi: 'बेचने की कीमत कितने रुपये है?',
    hinglish: 'Selling price kitne rupaye hai?',
  },
  stock: {
    en: 'How many pieces do you have in stock?',
    hi: 'स्टॉक में कितने पीस हैं?',
    hinglish: 'Stock mein kitne pieces hain?',
  },
  policy: {
    en: 'What is your return policy for this product?',
    hi: 'इस प्रोडक्ट की रिटर्न पॉलिसी क्या है?',
    hinglish: 'Is product ki return policy kya hai?',
  },
  brand: {
    en: 'Which brand is it? You can skip this.',
    hi: 'यह किस ब्रांड का है? आप इसे छोड़ सकते हैं।',
    hinglish: 'Yeh kis brand ka hai? Aap ise skip kar sakte hain.',
  },
  mrp: {
    en: 'What is the original price (MRP) before discount? You can skip this.',
    hi: 'छूट से पहले की कीमत (MRP) क्या है? आप इसे छोड़ सकते हैं।',
    hinglish: 'Discount se pehle ka price (MRP) kya hai? Aap ise skip kar sakte hain.',
  },
  occasion: {
    en: 'Any occasions it suits, like Wedding or Casual? You can skip this.',
    hi: 'यह किन मौकों के लिए ठीक है, जैसे शादी या कैजुअल? आप इसे छोड़ सकते हैं।',
    hinglish: 'Yeh kin occasions ke liye hai, jaise Wedding ya Casual? Aap ise skip kar sakte hain.',
  },
  ageGroups: {
    en: 'Which age groups is it for? You can skip this.',
    hi: 'यह किस उम्र के लोगों के लिए है? आप इसे छोड़ सकते हैं।',
    hinglish: 'Yeh kis age group ke liye hai? Aap ise skip kar sakte hain.',
  },
  mockups: {
    en: 'Want me to create professional product photos from your picture? You can skip this.',
    hi: 'क्या मैं आपकी फोटो से प्रोफेशनल प्रोडक्ट फोटो बनाऊँ? आप इसे छोड़ सकते हैं।',
    hinglish: 'Kya main aapki photo se professional product photos banaun? Aap ise skip kar sakte hain.',
  },
};

const REVIEW_READY: Lines = {
  en: 'Everything is ready. Review the details below, then tap Publish.',
  hi: 'सब कुछ तैयार है। नीचे विवरण देखिए, फिर Publish दबाइए।',
  hinglish: 'Sab kuch ready hai. Neeche details dekhiye, phir Publish dabaiye.',
};
const REVIEW_BLOCKED: Lines = {
  en: 'Your draft is saved. Before you can publish:',
  hi: 'आपका ड्राफ्ट सेव हो गया है। Publish करने से पहले:',
  hinglish: 'Aapka draft save ho gaya hai. Publish karne se pehle:',
};
const SAVED: Lines = { en: 'Saved', hi: 'सेव किया', hinglish: 'Save kiya' };
const NOT_UNDERSTOOD: Lines = {
  en: 'I did not catch a product detail in that. ',
  hi: 'मुझे इसमें प्रोडक्ट की कोई जानकारी नहीं मिली। ',
  hinglish: 'Mujhe isme product ki koi detail nahi mili. ',
};
const EDIT_PROMPTS: Record<string, Lines> = {
  category: { en: 'Choose the new category.', hi: 'नई कैटेगरी चुनिए।', hinglish: 'Nayi category chuniye.' },
  gender: { en: 'Who is it for?', hi: 'यह किसके लिए है?', hinglish: 'Yeh kiske liye hai?' },
  name: { en: 'Send the new product name.', hi: 'प्रोडक्ट का नया नाम भेजिए।', hinglish: 'Product ka naya naam bhejiye.' },
  description: {
    en: 'Send the new short description.', hi: 'नया छोटा विवरण भेजिए।', hinglish: 'Naya chhota description bhejiye.',
  },
  structure: QUESTIONS.variantGrid,
  colors: QUESTIONS.variantGrid,
  sizes: QUESTIONS.variantGrid,
  price: QUESTIONS.variantGrid,
  stock: QUESTIONS.variantGrid,
  policy: QUESTIONS.policy,
  brand: { en: 'Choose the brand.', hi: 'ब्रांड चुनिए।', hinglish: 'Brand chuniye.' },
  mrp: { en: 'Send the new MRP in rupees.', hi: 'नया MRP रुपये में भेजिए।', hinglish: 'Naya MRP rupaye mein bhejiye.' },
  occasion: QUESTIONS.occasion,
  ageGroups: QUESTIONS.ageGroups,
};

export const question = (field: GuideField, lang: ReplyLanguage, ctx: { issues?: string[] } = {}): string => {
  if (field === 'review') {
    return ctx.issues?.length
      ? `${REVIEW_BLOCKED[lang]}\n${ctx.issues.map((i) => `- ${i}`).join('\n')}`
      : REVIEW_READY[lang];
  }
  return QUESTIONS[field][lang];
};

export const editQuestion = (field: string, lang: ReplyLanguage): string =>
  (EDIT_PROMPTS[field] ?? EDIT_PROMPTS['name']!)[lang];

/** "Saved: price ₹899, stock 10." from plain English fragments. */
export const acknowledgement = (saved: string[], lang: ReplyLanguage): string =>
  saved.length ? `${SAVED[lang]}: ${saved.join(', ')}. ` : '';

export const notUnderstood = (lang: ReplyLanguage): string => NOT_UNDERSTOOD[lang];

/** The draft copy quoted back for the confirm step. */
export const copyPreview = (name: string, description: string): string =>
  `Name: ${name}\nDescription: ${description}`;
