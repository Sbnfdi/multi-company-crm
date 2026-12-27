// Per-company language dictionary. Keys are the English source strings.
// Coverage: main navigation, shell, Settings screen, quote/invoice document
// labels, Phase B/C screen headings and common actions. Deeper form labels,
// table text and reports still render in English.
export const LANGUAGES = [
  { code: 'en', label: 'English', dir: 'ltr' },
  { code: 'ur', label: 'اردو (Urdu)', dir: 'rtl' },
  { code: 'ar', label: 'العربية (Arabic)', dir: 'rtl' },
];

const ur = {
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
  'Workspace overview': 'ورک اسپیس کا جائزہ', 'Sign out': 'سائن آؤٹ',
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
  Invoice: 'انوائس', Quote: 'کوٹیشن', 'Billed to': 'بل بنام',
  'Prepared for': 'تیار کردہ برائے', Description: 'تفصیل', Quantity: 'مقدار',
  'Unit price': 'فی یونٹ قیمت', Amount: 'رقم', Subtotal: 'ذیلی مجموعہ',
  Discount: 'رعایت', Total: 'کل', Paid: 'ادا شدہ', 'Balance due': 'بقیہ رقم',
  Date: 'تاریخ', 'Due date': 'آخری تاریخ', 'Valid until': 'قابلِ قبول تا',
  Status: 'حیثیت', Print: 'پرنٹ کریں', Close: 'بند کریں', View: 'دیکھیں',
  'Walk-in customer': 'واک اِن گاہک',
  Employees: 'ملازمین', Payroll: 'تنخواہ', Documents: 'دستاویزات', Storefront: 'آن لائن اسٹور',
  Approvals: 'منظوریاں', Integrations: 'انٹیگریشنز', Attendance: 'حاضری', 'Leave requests': 'چھٹی کی درخواستیں',
  'Add employee': 'ملازم شامل کریں', Hiring: 'بھرتی', 'Performance reviews': 'کارکردگی جائزے',
  'Run payroll': 'تنخواہ چلائیں', 'E-signatures': 'ای دستخط', 'Company wiki': 'کمپنی وکی',
  'Add document': 'دستاویز شامل کریں', 'Online storefront': 'آن لائن اسٹور فرنٹ', 'Customer portal': 'کسٹمر پورٹل',
  'Approval rules': 'منظوری کے اصول', 'Approval inbox': 'منظوری ان باکس', 'Role permissions': 'کردار کی اجازتیں',
};

const ar = {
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
  'Workspace overview': 'نظرة عامة على مساحة العمل', 'Sign out': 'تسجيل الخروج',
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
  Invoice: 'فاتورة', Quote: 'عرض سعر', 'Billed to': 'فاتورة إلى',
  'Prepared for': 'مُعدّ لـ', Description: 'الوصف', Quantity: 'الكمية',
  'Unit price': 'سعر الوحدة', Amount: 'المبلغ', Subtotal: 'المجموع الفرعي',
  Discount: 'الخصم', Total: 'الإجمالي', Paid: 'المدفوع', 'Balance due': 'الرصيد المستحق',
  Date: 'التاريخ', 'Due date': 'تاريخ الاستحقاق', 'Valid until': 'صالح حتى',
  Status: 'الحالة', Print: 'طباعة', Close: 'إغلاق', View: 'عرض',
  'Walk-in customer': 'عميل مباشر',
  Employees: 'الموظفون', Payroll: 'الرواتب', Documents: 'المستندات', Storefront: 'المتجر الإلكتروني',
  Approvals: 'الموافقات', Integrations: 'التكاملات', Attendance: 'الحضور', 'Leave requests': 'طلبات الإجازة',
  'Add employee': 'إضافة موظف', Hiring: 'التوظيف', 'Performance reviews': 'تقييمات الأداء',
  'Run payroll': 'تشغيل الرواتب', 'E-signatures': 'التوقيعات الإلكترونية', 'Company wiki': 'ويكي الشركة',
  'Add document': 'إضافة مستند', 'Online storefront': 'واجهة المتجر', 'Customer portal': 'بوابة العملاء',
  'Approval rules': 'قواعد الموافقة', 'Approval inbox': 'صندوق الموافقات', 'Role permissions': 'صلاحيات الأدوار',
};

const dictionaries = { ur, ar };
export function translator(language) {
  const dict = dictionaries[language] || {};
  return key => dict[key] || key;
}
export function languageDir(language) {
  return LANGUAGES.find(l => l.code === language)?.dir || 'ltr';
}
