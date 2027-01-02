// Per-company language dictionary. Keys are the English source strings.
// Base dictionary (nav/shell/settings/documents) ships in the main bundle;
// the full-website dictionary (src/i18n-extra.js, every module's labels,
// buttons, empty states and messages) is lazy-loaded only when Urdu/Arabic
// is active, then applied to the whole rendered UI by applyLanguage()'s
// DOM translator below — so no screen can be left untranslated just
// because a component forgot to wrap a string in t().
export const LANGUAGES = [
  { code: 'en', label: 'English', dir: 'ltr' },
  { code: 'ur', label: 'اردو (Urdu)', dir: 'rtl' },
  { code: 'ar', label: 'العربية (Arabic)', dir: 'rtl' },
];

const ur = {
  Workspace: 'ورک اسپیس', Sell: 'فروخت', Operate: 'آپریشنز', Finance: 'مالیات', 'People & documents': 'لوگ اور دستاویزات', Company: 'کمپنی',
  Overview: 'جائزہ', Contacts: 'رابطے', 'Follow-ups': 'فالو اپ', Opportunities: 'مواقع',
  Quotes: 'کوٹیشنز', Invoices: 'انوائسز', Inbox: 'ان باکس', Inventory: 'انوینٹری',
  Purchasing: 'خریداری', 'Supplier bills': 'سپلائر بل', Expenses: 'اخراجات',
  Accounting: 'اکاؤنٹنگ', Reports: 'رپورٹس', Manufacturing: 'مینوفیکچرنگ',
  'Quality & maintenance': 'معیار اور دیکھ بھال', 'Point of sale': 'پوائنٹ آف سیل',
  'Companies & branches': 'کمپنیاں اور شاخیں', Settings: 'ترتیبات', Operations: 'آپریشنز', Contracts: 'معاہدے', Rentals: 'کرایہ و بکنگ', Campaigns: 'مہمات', Automation: 'خودکاری', Projects: 'منصوبے', Helpdesk: 'ہیلپ ڈیسک',
  POS: 'POS', Companies: 'کمپنیاں',
  'BUSINESS WORKSPACE': 'کاروباری ورک اسپیس', 'BUSINESS OS': 'بزنس OS',
  'All branches': 'تمام شاخیں', Branch: 'شاخ', 'COMPANY WORKSPACES': 'کمپنی ورک اسپیسز',
  'BRANCH VIEW': 'شاخ کا منظر', 'Branch workspace': 'شاخ ورک اسپیس',
  'Workspace overview': 'ورک اسپیس کا جائزہ', 'Sign out': 'سائن آؤٹ', 'Are you sure you want to sign out?': 'کیا آپ واقعی سائن آؤٹ کرنا چاہتے ہیں؟', 'No, stay': 'نہیں، رہیں', 'Yes, sign out': 'ہاں، سائن آؤٹ کریں', 'Signing out…': 'سائن آؤٹ ہو رہا ہے…',
  'Are you sure?': 'کیا آپ کو یقین ہے؟', 'No, cancel': 'نہیں، منسوخ کریں', 'Yes, continue': 'ہاں، جاری رکھیں', Notice: 'اطلاع', OK: 'ٹھیک ہے', Delete: 'حذف کریں', Remove: 'ہٹائیں', Archive: 'محفوظ کریں', Continue: 'جاری رکھیں', Cancel: 'منسوخ کریں',
  'Team inbox': 'ٹیم ان باکس', Search: 'تلاش کریں',
  'Company settings': 'کمپنی کی ترتیبات',
  'Make this workspace look and read like your company.': 'اس ورک اسپیس کو اپنی کمپنی جیسا بنائیں۔',
  'Only owners and administrators can change these settings.': 'صرف مالک اور منتظم یہ ترتیبات بدل سکتے ہیں۔',
  'Company name': 'کمپنی کا نام', 'Company logo': 'کمپنی کا لوگو',
  'Upload logo': 'لوگو اپ لوڈ کریں', 'Remove logo': 'لوگو ہٹائیں',
  'PNG, JPEG or WebP, up to 512 KB.': 'PNG، JPEG یا WebP، زیادہ سے زیادہ 512 KB۔',
  'Primary colour': 'بنیادی رنگ', 'Accent colour': 'نمایاں رنگ',
  Language: 'زبان', Currency: 'کرنسی', 'Currency code': 'کرنسی کوڈ',
  'Currency symbol': 'کرنسی کی علامت', 'Date format': 'تاریخ کی شکل',
  'Invoice details': 'انوائس کی تفصیلات', 'Address': 'پتہ', Phone: 'فون',
  Email: 'ای میل', Website: 'ویب سائٹ', 'Tax label': 'ٹیکس کا نام',
  'Invoice footer': 'انوائس فوٹر', 'Save settings': 'ترتیبات محفوظ کریں',
  'Saving…': 'محفوظ ہو رہا ہے…', 'Settings saved.': 'ترتیبات محفوظ ہو گئیں۔',
  'Live preview': 'لائیو پیش نظارہ', Branding: 'برانڈنگ',
  Invoice: 'انوائس', 'Tax Invoice': 'ٹیکس انوائس', Details: 'تفصیلات', 'Pay to IBAN': 'IBAN پر ادائیگی کریں', 'Prices include VAT': 'قیمتیں VAT شامل ہیں', Quote: 'کوٹیشن', 'Billed to': 'بل بنام', 'Seller / البائع': 'فروخت کنندہ / البائع', Seller: 'فروخت کنندہ',
  'Prepared for': 'تیار کردہ برائے', Description: 'تفصیل', Quantity: 'مقدار',
  'Unit price': 'فی یونٹ قیمت', Amount: 'رقم', Subtotal: 'ذیلی مجموعہ',
  Discount: 'رعایت', Total: 'کل', Paid: 'ادا شدہ', 'Balance due': 'بقیہ رقم',
  Date: 'تاریخ', 'Due date': 'آخری تاریخ', 'Payment due': 'ادائیگی واجب', 'Valid until': 'قابلِ قبول تا',
  Status: 'حیثیت', Print: 'پرنٹ کریں', Close: 'بند کریں', View: 'دیکھیں',
  'Walk-in customer': 'واک اِن گاہک',
  Employees: 'ملازمین', Payroll: 'تنخواہ', Documents: 'دستاویزات', Storefront: 'آن لائن اسٹور',
  Approvals: 'منظوریاں', Integrations: 'انٹیگریشنز', Attendance: 'حاضری', 'Leave requests': 'چھٹی کی درخواستیں',
  'Add employee': 'ملازم شامل کریں', Hiring: 'بھرتی', 'Performance reviews': 'کارکردگی جائزے',
  'Run payroll': 'تنخواہ چلائیں', 'E-signatures': 'ای دستخط', 'Company wiki': 'کمپنی وکی',
  'Add document': 'دستاویز شامل کریں', 'Online storefront': 'آن لائن اسٹور فرنٹ', 'Customer portal': 'کسٹمر پورٹل',
  'Approval rules': 'منظوری کے اصول', 'Approval inbox': 'منظوری ان باکس', 'Role permissions': 'کردار کی اجازتیں',
  'Your WhatsApp number': 'آپ کا واٹس ایپ نمبر', 'Your email address': 'آپ کا ای میل پتہ', 'Your SMS sender': 'آپ کا SMS بھیجنے والا',
  'Test connection': 'کنکشن ٹیسٹ کریں', 'Remove saved keys': 'محفوظ کیز ہٹائیں',
};

const ar = {
  Workspace: 'مساحة العمل', Sell: 'المبيعات', Operate: 'التشغيل', Finance: 'المالية', 'People & documents': 'الأشخاص والمستندات', Company: 'الشركة',
  Overview: 'نظرة عامة', Contacts: 'جهات الاتصال', 'Follow-ups': 'المتابعات', Opportunities: 'الفرص',
  Quotes: 'عروض الأسعار', Invoices: 'الفواتير', Inbox: 'البريد الوارد', Inventory: 'المخزون',
  Purchasing: 'المشتريات', 'Supplier bills': 'فواتير الموردين', Expenses: 'المصروفات',
  Accounting: 'المحاسبة', Reports: 'التقارير', Manufacturing: 'التصنيع',
  'Quality & maintenance': 'الجودة والصيانة', 'Point of sale': 'نقطة البيع',
  'Companies & branches': 'الشركات والفروع', Settings: 'الإعدادات', Operations: 'العمليات', Contracts: 'العقود', Rentals: 'الإيجارات والحجوزات', Campaigns: 'الحملات', Automation: 'الأتمتة', Projects: 'المشاريع', Helpdesk: 'مكتب المساعدة',
  POS: 'POS', Companies: 'الشركات',
  'BUSINESS WORKSPACE': 'مساحة عمل الأعمال', 'BUSINESS OS': 'نظام الأعمال',
  'All branches': 'كل الفروع', Branch: 'فرع', 'COMPANY WORKSPACES': 'مساحات عمل الشركة',
  'BRANCH VIEW': 'عرض الفرع', 'Branch workspace': 'مساحة عمل الفرع',
  'Workspace overview': 'نظرة عامة على مساحة العمل', 'Sign out': 'تسجيل الخروج', 'Are you sure you want to sign out?': 'هل أنت متأكد أنك تريد تسجيل الخروج؟', 'No, stay': 'لا، ابقَ', 'Yes, sign out': 'نعم، سجّل الخروج', 'Signing out…': 'جارٍ تسجيل الخروج…',
  'Are you sure?': 'هل أنت متأكد؟', 'No, cancel': 'لا، إلغاء', 'Yes, continue': 'نعم، متابعة', Notice: 'تنبيه', OK: 'حسنًا', Delete: 'حذف', Remove: 'إزالة', Archive: 'أرشفة', Continue: 'متابعة', Cancel: 'إلغاء',
  'Team inbox': 'بريد الفريق', Search: 'بحث',
  'Company settings': 'إعدادات الشركة',
  'Make this workspace look and read like your company.': 'اجعل مساحة العمل هذه تعكس هوية شركتك.',
  'Only owners and administrators can change these settings.': 'يمكن للمالكين والمسؤولين فقط تغيير هذه الإعدادات.',
  'Company name': 'اسم الشركة', 'Company logo': 'شعار الشركة',
  'Upload logo': 'رفع الشعار', 'Remove logo': 'إزالة الشعار',
  'PNG, JPEG or WebP, up to 512 KB.': 'PNG أو JPEG أو WebP، حتى 512 كيلوبايت.',
  'Primary colour': 'اللون الأساسي', 'Accent colour': 'لون التمييز',
  Language: 'اللغة', Currency: 'العملة', 'Currency code': 'رمز العملة',
  'Currency symbol': 'علامة العملة', 'Date format': 'تنسيق التاريخ',
  'Invoice details': 'تفاصيل الفاتورة', 'Address': 'العنوان', Phone: 'الهاتف',
  Email: 'البريد الإلكتروني', Website: 'الموقع الإلكتروني', 'Tax label': 'اسم الضريبة',
  'Invoice footer': 'تذييل الفاتورة', 'Save settings': 'حفظ الإعدادات',
  'Saving…': 'جارٍ الحفظ…', 'Settings saved.': 'تم حفظ الإعدادات.',
  'Live preview': 'معاينة مباشرة', Branding: 'الهوية البصرية',
  Invoice: 'فاتورة', 'Tax Invoice': 'فاتورة ضريبية', Details: 'التفاصيل', 'Pay to IBAN': 'الدفع إلى IBAN', 'Prices include VAT': 'الأسعار شاملة ضريبة القيمة المضافة', Quote: 'عرض سعر', 'Billed to': 'فاتورة إلى', 'Seller / البائع': 'البائع', Seller: 'البائع',
  'Prepared for': 'مُعدّ لـ', Description: 'الوصف', Quantity: 'الكمية',
  'Unit price': 'سعر الوحدة', Amount: 'المبلغ', Subtotal: 'المجموع الفرعي',
  Discount: 'الخصم', Total: 'الإجمالي', Paid: 'المدفوع', 'Balance due': 'الرصيد المستحق',
  Date: 'التاريخ', 'Due date': 'تاريخ الاستحقاق', 'Payment due': 'استحقاق الدفع', 'Valid until': 'صالح حتى',
  Status: 'الحالة', Print: 'طباعة', Close: 'إغلاق', View: 'عرض',
  'Walk-in customer': 'عميل مباشر',
  Employees: 'الموظفون', Payroll: 'الرواتب', Documents: 'المستندات', Storefront: 'المتجر الإلكتروني',
  Approvals: 'الموافقات', Integrations: 'التكاملات', Attendance: 'الحضور', 'Leave requests': 'طلبات الإجازة',
  'Add employee': 'إضافة موظف', Hiring: 'التوظيف', 'Performance reviews': 'تقييمات الأداء',
  'Run payroll': 'تشغيل الرواتب', 'E-signatures': 'التوقيعات الإلكترونية', 'Company wiki': 'ويكي الشركة',
  'Add document': 'إضافة مستند', 'Online storefront': 'واجهة المتجر', 'Customer portal': 'بوابة العملاء',
  'Approval rules': 'قواعد الموافقة', 'Approval inbox': 'صندوق الموافقات', 'Role permissions': 'صلاحيات الأدوار',
  'Your WhatsApp number': 'رقم واتساب الخاص بشركتك', 'Your email address': 'بريد شركتك الإلكتروني', 'Your SMS sender': 'مرسل SMS الخاص بشركتك',
  'Test connection': 'اختبار الاتصال', 'Remove saved keys': 'إزالة المفاتيح المحفوظة',
};

const dictionaries = { ur: { ...ur }, ar: { ...ar } };
let extraLoaded = false;
export function registerExtraDictionaries(extra) {
  if (!extra || extraLoaded) return;
  extraLoaded = true;
  for (const code of ['ur', 'ar']) Object.assign(dictionaries[code], extra[code] || {});
}
export function dictionarySize(language) {
  return Object.keys(dictionaries[language] || {}).length;
}

// Dynamic strings (counts, periods, amounts) that exact-match lookup
// cannot cover. Each pattern captures the variable part.
const PATTERNS = {
  ur: [
    [/^LAST (\d+) DAYS$/, m => `پچھلے ${m[1]} دن`],
    [/^(\d+) days$/, m => `${m[1]} دن`],
    [/^(\d+) day$/, m => `${m[1]} دن`],
    [/^(\d+) sold$/, m => `${m[1]} فروخت`],
    [/^Collected \((\d+)d\)$/, m => `وصول شدہ (${m[1]} دن)`],
    [/^((?:[A-Z]{3} )?[\d.,]+) pending$/, m => `${m[1]} زیرِ التوا`],
    [/^Search ((?:\S+ ){0,2}\S+)…$/, m => `${translateText(m[1], 'ur')} تلاش کریں…`],
    [/^Search ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ur')} تلاش کریں`],
    [/^Open ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ur')} کھولیں`],
    [/^Add ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ur')} شامل کریں`],
    [/^New ((?:\S+ ){0,2}\S+)$/, m => `نیا ${translateText(m[1], 'ur')}`],
    [/^Edit ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ur')} میں ترمیم کریں`],
    [/^Loading ((?:\S+ ){0,2}\S+)…$/, m => `${translateText(m[1], 'ur')} لوڈ ہو رہا ہے…`],
    [/^No ((?:\S+ ){0,2}\S+) yet$/, m => `ابھی کوئی ${translateText(m[1], 'ur')} نہیں`],
    [/^((?:[A-Z]{3} )?[\d.,]+) left$/, m => `${m[1]} باقی`],
    [/^((?:[A-Z]{3} )?[\d.,]+) overdue$/, m => `${m[1]} واجب الادا`],
    [/^Delete (.+) permanently\?$/, m => `${m[1]} مستقل طور پر حذف کریں؟`],
    [/^Archive "(.+)"\?$/, m => `"${m[1]}" محفوظ کریں؟`],
    [/^Delete contact "(.+)"\?$/, m => `رابطہ "${m[1]}" حذف کریں؟`],
    [/^Cancel installment plan (.+)\?$/, m => `قسطوں کا منصوبہ ${m[1]} منسوخ کریں؟`],
    [/^Close accounting period (.+)\?$/, m => `اکاؤنٹنگ مدت ${m[1]} بند کریں؟`],
    [/^Due (\d.*)$/, m => `آخری تاریخ ${m[1]}`],
    [/^Closed (\d.*)$/, m => `بند ${m[1]}`],
    [/^Expired (\d.*)$/, m => `میعاد ختم ${m[1]}`],
    [/^Graphs could not load — (.+)$/, m => `گراف لوڈ نہیں ہو سکے — ${m[1]}`],
    [/^Link copied: (.+)$/, m => `لنک نقل ہو گیا: ${m[1]}`],
    [/^Low stock: (.+)$/, m => `کم اسٹاک: ${m[1]}`],
    [/^Installment schedule (.+)$/, m => `قسطوں کا شیڈول ${m[1]}`],
    [/^(\d+[-–]\d+) days overdue$/, m => `${m[1]} دن واجب الادا`],
    [/^Countdown re-applied to (\d+) unpaid invoice\(s\)\.$/, m => `کاؤنٹ ڈاؤن ${m[1]} غیر ادا شدہ انوائسز پر دوبارہ لاگو ہو گیا۔`],
    [/^⏳ Reminder countdown: (.+) left$/, m => `⏳ یاددہانی کاؤنٹ ڈاؤن: ${m[1]} باقی`],
    [/^⚠ Reminder countdown ended (.+) ago$/, m => `⚠ یاددہانی کاؤنٹ ڈاؤن ${m[1]} پہلے ختم ہو گیا`],
    [/^Payment due (.+)$/, m => `ادائیگی واجب ${m[1]}`],
    [/^Delete ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ur')} حذف کریں`],
  ],
  ar: [
    [/^LAST (\d+) DAYS$/, m => `آخر ${m[1]} يوم`],
    [/^(\d+) days$/, m => `${m[1]} يوم`],
    [/^(\d+) day$/, m => `${m[1]} يوم`],
    [/^(\d+) sold$/, m => `بيع ${m[1]}`],
    [/^Collected \((\d+)d\)$/, m => `المحصّل (${m[1]} يوم)`],
    [/^((?:[A-Z]{3} )?[\d.,]+) pending$/, m => `${m[1]} قيد الانتظار`],
    [/^Search ((?:\S+ ){0,2}\S+)…$/, m => `ابحث في ${translateText(m[1], 'ar')}…`],
    [/^Search ((?:\S+ ){0,2}\S+)$/, m => `ابحث في ${translateText(m[1], 'ar')}`],
    [/^Open ((?:\S+ ){0,2}\S+)$/, m => `افتح ${translateText(m[1], 'ar')}`],
    [/^Add ((?:\S+ ){0,2}\S+)$/, m => `أضف ${translateText(m[1], 'ar')}`],
    [/^New ((?:\S+ ){0,2}\S+)$/, m => `${translateText(m[1], 'ar')} جديد`],
    [/^Edit ((?:\S+ ){0,2}\S+)$/, m => `تعديل ${translateText(m[1], 'ar')}`],
    [/^Loading ((?:\S+ ){0,2}\S+)…$/, m => `جارٍ تحميل ${translateText(m[1], 'ar')}…`],
    [/^No ((?:\S+ ){0,2}\S+) yet$/, m => `لا يوجد ${translateText(m[1], 'ar')} بعد`],
    [/^((?:[A-Z]{3} )?[\d.,]+) left$/, m => `المتبقي ${m[1]}`],
    [/^((?:[A-Z]{3} )?[\d.,]+) overdue$/, m => `${m[1]} متأخر`],
    [/^Delete (.+) permanently\?$/, m => `حذف ${m[1]} نهائيًا؟`],
    [/^Archive "(.+)"\?$/, m => `أرشفة "${m[1]}"؟`],
    [/^Delete contact "(.+)"\?$/, m => `حذف جهة الاتصال "${m[1]}"؟`],
    [/^Cancel installment plan (.+)\?$/, m => `إلغاء خطة الأقساط ${m[1]}؟`],
    [/^Close accounting period (.+)\?$/, m => `إغلاق الفترة المحاسبية ${m[1]}؟`],
    [/^Due (\d.*)$/, m => `يستحق ${m[1]}`],
    [/^Closed (\d.*)$/, m => `مغلق ${m[1]}`],
    [/^Expired (\d.*)$/, m => `منتهي الصلاحية ${m[1]}`],
    [/^Graphs could not load — (.+)$/, m => `تعذّر تحميل الرسوم — ${m[1]}`],
    [/^Link copied: (.+)$/, m => `تم نسخ الرابط: ${m[1]}`],
    [/^Low stock: (.+)$/, m => `مخزون منخفض: ${m[1]}`],
    [/^Installment schedule (.+)$/, m => `جدول الأقساط ${m[1]}`],
    [/^(\d+[-–]\d+) days overdue$/, m => `متأخر ${m[1]} يوم`],
    [/^Countdown re-applied to (\d+) unpaid invoice\(s\)\.$/, m => `أُعيد تطبيق العدّ التنازلي على ${m[1]} فاتورة غير مدفوعة.`],
    [/^⏳ Reminder countdown: (.+) left$/, m => `⏳ العد التنازلي للتذكير: المتبقي ${m[1]}`],
    [/^⚠ Reminder countdown ended (.+) ago$/, m => `⚠ انتهى العد التنازلي للتذكير قبل ${m[1]}`],
    [/^Payment due (.+)$/, m => `استحقاق الدفع ${m[1]}`],
    [/^Delete ((?:\S+ ){0,2}\S+)$/, m => `حذف ${translateText(m[1], 'ar')}`],
  ],
};

export function translateText(text, language) {
  if (!text || language === 'en' || !dictionaries[language]) return text;
  const dict = dictionaries[language];
  if (dict[text]) return dict[text];
  for (const [re, fn] of PATTERNS[language] || []) {
    const m = re.exec(text);
    if (m) { try { return fn(m); } catch { return text; } }
  }
  return text;
}

export function translator(language) {
  return key => translateText(key, language);
}
export function languageDir(language) {
  return LANGUAGES.find(l => l.code === language)?.dir || 'ltr';
}

// ---- Whole-website DOM translator -------------------------------------
// Translates every rendered text node + placeholder/title/aria-label by
// exact dictionary match (user data such as names only changes if it is
// literally a UI phrase). Originals are remembered so switching back to
// English restores the exact source text. A MutationObserver covers
// route changes, modals, toasts and async lists. English = observer off,
// DOM untouched (default rendering identical).
const ATTRS = ['placeholder', 'title', 'aria-label'];
let observer = null;
let currentLanguage = 'en';
const originals = new WeakMap(); // node/element -> {text} or {attr: value}
const tracked = new Set();
let applying = false;

function remember(node, key, value) {
  let rec = originals.get(node);
  if (!rec) { rec = {}; originals.set(node, rec); tracked.add(node); }
  if (!(key in rec)) rec[key] = value;
}

function translateNode(node, language) {
  const raw = node.nodeValue;
  if (!raw || !/[A-Za-z]{2}/.test(raw)) return;
  const parent = node.parentElement;
  if (!parent || parent.closest('script,style,textarea,[data-no-translate]')) return;
  remember(node, 'text', raw);
  const source = originals.get(node).text;
  const trimmed = source.trim();
  const translated = translateText(trimmed, language);
  const next = translated === trimmed ? source : source.replace(trimmed, translated);
  if (node.nodeValue !== next) node.nodeValue = next;
}

function translateElement(el, language) {
  if (el.closest?.('[data-no-translate]')) return;
  for (const attr of ATTRS) {
    const value = el.getAttribute?.(attr);
    if (!value || !/[A-Za-z]{2}/.test(value)) continue;
    remember(el, attr, value);
    const source = originals.get(el)[attr];
    const translated = translateText(source.trim(), language);
    if (el.getAttribute(attr) !== translated) el.setAttribute(attr, translated);
  }
}

function translateTree(root, language) {
  if (!root || typeof document === 'undefined') return;
  applying = true;
  try {
    if (root.nodeType === 3) translateNode(root, language);
    const scope = root.nodeType === 1 ? root : document.body;
    if (!scope) return;
    translateElement(scope, language);
    scope.querySelectorAll?.('[placeholder],[title],[aria-label]').forEach(el => translateElement(el, language));
    const walker = document.createTreeWalker(scope, window.NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) translateNode(node, language);
  } finally { applying = false; }
}

function restoreAll() {
  applying = true;
  try {
    for (const node of tracked) {
      const rec = originals.get(node);
      if (!rec) continue;
      if (node.nodeType === 3 && 'text' in rec) node.nodeValue = rec.text;
      else if (node.nodeType === 1) for (const attr of ATTRS) if (attr in rec) node.setAttribute(attr, rec[attr]);
    }
  } finally { applying = false; }
}

let extraPromise = null;
function loadExtra() {
  if (extraLoaded) return Promise.resolve();
  if (!extraPromise) {
    extraPromise = import('./i18n-extra.js')
      .then(m => registerExtraDictionaries(m.default || m))
      .catch(() => { extraPromise = null; });
  }
  return extraPromise;
}

export const LANGUAGE_STORAGE_KEY = 'fieldnote-language';
export function storedLanguage() {
  try {
    const v = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return LANGUAGES.some(l => l.code === v) ? v : 'en';
  } catch { return 'en'; }
}

// Apply a language to the whole website: <html lang/dir> (RTL), persist
// locally (login/public pages + next visit; company setting persists it
// server-side per company), lazy-load the full dictionary, translate the
// current DOM and keep translating everything React renders afterwards.
export function applyLanguage(language) {
  const lang = LANGUAGES.some(l => l.code === language) ? language : 'en';
  currentLanguage = lang;
  if (typeof document === 'undefined') return Promise.resolve(lang);
  document.documentElement.lang = lang;
  document.documentElement.dir = languageDir(lang);
  try { window.localStorage.setItem(LANGUAGE_STORAGE_KEY, lang); } catch { /* private mode */ }
  if (lang === 'en') {
    observer?.disconnect(); observer = null;
    restoreAll();
    return Promise.resolve(lang);
  }
  const run = () => {
    if (currentLanguage !== lang) return;
    translateTree(document.body, lang);
    if (!observer) {
      let queued = false;
      observer = new MutationObserver(mutations => {
        if (applying || queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          if (currentLanguage === 'en') return;
          for (const m of mutations) {
            if (m.type === 'characterData') translateNode(m.target, currentLanguage);
            m.addedNodes?.forEach(n => translateTree(n, currentLanguage));
          }
        });
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  };
  run(); // base dictionary immediately, full dictionary when it lands
  return loadExtra().then(() => { run(); return lang; });
}
