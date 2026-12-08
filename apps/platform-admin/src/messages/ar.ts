import type { Dictionary } from "./en";

/** Arabic (RTL) copy for the Morbeh platform admin. Typed against the English dictionary: a missing key is a compile error. */
export const ar: Dictionary = {
  brand: "مربح",
  shell: {
    title: "منصة مربح",
    roleAdmin: "مدير المنصة",
  },
  nav: {
    primary: "الرئيسية",
    openMenu: "فتح القائمة",
    overview: "نظرة عامة",
    merchants: "المتاجر",
  },
  topbar: {
    account: "الحساب",
    signOut: "تسجيل الخروج",
    language: "اللغة",
  },
  states: {
    loadFailed: "تعذّر التحميل",
    tryAgain: "حاول مرة أخرى",
    unauthorized: "ليس لديك صلاحية الاطلاع على هذه الأرقام.",
    modeOff: {
      title: "المنصة ليست في وضع المتاجر المتعددة",
      body: "تعمل هذه اللوحة فقط عندما تكون المنصة في وضع المتاجر المتعددة. التشغيل الحالي في وضع المتجر الواحد، فلا يوجد ما يُعرض هنا.",
    },
    unavailable: {
      label: "غير متاح",
      readFailed: "تعذّرت القراءة حاليًا",
      notConfigured: "لم يتم الإعداد بعد",
      unknown: "غير معروف",
    },
  },
  pagination: {
    previous: "السابق",
    next: "التالي",
  },
  notFound: {
    title: "الصفحة غير موجودة",
    body: "لا توجد صفحة على هذا العنوان. تحقق من الرابط، أو ارجع إلى النظرة العامة.",
    backToOverview: "العودة إلى النظرة العامة",
  },
  forbidden: {
    title: "تم رفض الوصول",
    body: "ليس لحسابك صلاحية استخدام لوحة المنصة. إذا كنت ترى أن هذا خطأ، اطلب من مدير المنصة مراجعة دورك.",
    signOut: "تسجيل الخروج",
  },
  errorPage: {
    title: "حدث خطأ ما",
    body: "وقع خطأ غير متوقع. حاول مرة أخرى، أو ارجع إلى النظرة العامة.",
    retry: "حاول مرة أخرى",
    backToOverview: "العودة إلى النظرة العامة",
  },
};
