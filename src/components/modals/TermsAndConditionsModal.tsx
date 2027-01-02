/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { memo } from 'react';
import { ChevronRight, Scale } from 'lucide-react';
import { soundManager } from '../../utils/sounds';
import { FullScreenSheet } from '../ui/FullScreenSheet';

export type TermsAudience = 'garage' | 'delegate';

interface TermsAndConditionsModalProps {
  onClose: () => void;
  /** Which document to show: each role only sees the terms that bind it. */
  audience: TermsAudience;
}

/**
 * Fullscreen terms & conditions view (redesigned from centered modal).
 *
 * Design decisions:
 * - Fullscreen (not centered modal) to match Subscribers/Reports/RechargeHistory
 *   layout pattern — visual unification across garage tabs.
 * - The "I agree" button is removed. The acknowledgment article already states
 *   that using the app = explicit irrevocable agreement, so a separate
 *   approval button is legally redundant and actually weakens the position
 *   (implies the user MUST click agree). The header back button is the only
 *   way out — same as every other fullscreen view.
 * - Two separate documents under one component (owner decision 2026-12-16):
 *   garages see the garage terms (vehicle liability, subscription packages —
 *   no delegate content); delegates see delegate-only terms (role, commission,
 *   data responsibility). A delegate clause must never reach a garage screen
 *   and vice versa.
 * - Legal text unchanged in intent (full liability waiver, indemnification,
 *   Egyptian jurisdiction). Proofread 2026-11-19: fixed broken grammar
 *   ("المنشأة التابع لها"), parallel-case list in Article 3, "العارضة" legal
 *   term, and rewrote the delegate commission note to match the actual server
 *   rule (50 EGP for every 400 EGP of cumulative spending by a
 *   delegate-created garage — see server/domain/packages.ts).
 */
export const TermsAndConditionsModal: React.FC<TermsAndConditionsModalProps> = memo(({ onClose, audience }) => {
  const handleClose = () => {
    try {
      soundManager.play('setting');
    } catch {
      // Ignore audio errors
    }
    onClose();
  };

  const isDelegate = audience === 'delegate';

  // Fullscreen page styled as a modal dialog: Escape closes it (same path
  // as the header back button, including the click sound) and keyboard
  // focus starts on the back button — FullScreenSheet owns the canvas.
  return (
    <FullScreenSheet onClose={handleClose}>
      {/* Header — matches Subscribers/RechargeHistory pattern */}
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-6 py-3 z-40 w-full shrink-0">
        <div className="max-w-4xl mx-auto flex items-center gap-4 w-full">
          <button
            type="button"
            onClick={handleClose}
            className="w-10 h-10 bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-5.5 h-5.5 text-[#4ADE80] dark:text-slate-950 stroke-[3.5]" />
          </button>
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#12813C] dark:text-[#4ADE80] flex items-center justify-center shrink-0">
              <Scale className="w-5 h-5" />
            </div>
            <div className="flex flex-col">
              <h1 className="text-base font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">
                الشروط والأحكام
              </h1>
              <p className="text-[10px] font-bold text-slate-400 mt-0.5">
                {isDelegate ? 'شروط عمل المندوب' : 'إخلاء المسؤولية القانونية'}
              </p>
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Content */}
      <main className="flex-1 overflow-y-auto custom-scrollbar-slate stable-scrollbar">
        <div className="max-w-2xl mx-auto w-full p-4 sm:p-6 space-y-5 text-slate-700 dark:text-slate-300 text-xs sm:text-sm leading-relaxed select-text pb-10">
          {isDelegate ? <DelegateTerms /> : <GarageTerms />}

          {/* Branding */}
          <div className="pt-6 flex items-center justify-center gap-3 select-none text-slate-400 dark:text-slate-500 font-bold text-[10px] md:text-xs tracking-wider uppercase">
            <div className="h-[1px] w-8 bg-gradient-to-l from-transparent to-slate-200 dark:to-slate-800" />
            <span>طُوِّر بواسطة أرق لتطوير البرمجيات</span>
            <div className="h-[1px] w-8 bg-gradient-to-r from-transparent to-slate-200 dark:to-slate-800" />
          </div>
        </div>
      </main>
    </FullScreenSheet>
  );
});

const NoticeBox: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="p-3.5 sm:p-4 rounded-2xl bg-[#16A34A]/10 border border-[#16A34A]/20 text-[#0B3D20] dark:text-[#BBF7D0] flex items-start gap-3">
    <p className="text-[11px] sm:text-xs opacity-90 leading-normal">{children}</p>
  </div>
);

const Article: React.FC<{ num: string; title: string; children: React.ReactNode }> = ({ num, title, children }) => (
  <section className="space-y-2">
    <div className="flex items-center gap-2 text-slate-900 dark:text-white font-black text-sm">
      <span className="w-6 h-6 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-xs font-mono text-[#12813C] dark:text-[#4ADE80]">{num}</span>
      <h4>{title}</h4>
    </div>
    {children}
  </section>
);

const GarageTerms: React.FC = () => (
  <>
    {/* Legal Notice Box */}
    <NoticeBox>
      باستخدامك أو تسجيلك للدخول في هذه المنظومة الإلكترونية، فإنك تقر وتوافق دون قيد أو شرط على كافة البنود والالتزامات وإخلاء المسؤولية القانونية الواردة أدناه، وتعد هذه الوثيقة عقداً قانونياً ملزماً ونهائياً لك وللمنشأة التي تتبعها.
    </NoticeBox>

    {/* Article 1 */}
    <Article num="١" title="المادة الأولى: الطبيعة القانونية للمنظومة">
      <p className="text-slate-600 dark:text-slate-400 pr-8">
        تُعد هذه المنظومة تطبيقاً تقنياً وأداة برمجية وسيطة مخصصة حصراً للمساعدة في التنظيم الإداري والتشغيلي الداخلي لمواقف السيارات والجراجات. ولا تُعد المنظومة أو مالكها أو مطوروها أو إدارتها بأي شكل من الأشكال:
      </p>
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-10 text-[11px] sm:text-xs">
        <li>طرفاً في أي عقد إيداع أو حراسة مبرم بين إدارة الجراج ومالكي المركبات أو المترددين عليه.</li>
        <li>حارساً قضائياً أو اتفاقياً أو وديعاً لأي مركبة أو متعلقات شخصية.</li>
        <li>شركة تأمين أو جهة حراسة أمنية أو ضامناً لأي تعويضات.</li>
      </ul>
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        وينحصر دور المنظومة في تزويد المشتركين ببرمجية سحابية لإدارة وتدوين السجلات فقط دون أي تدخل في إدارة الجراج الواقعية.
      </p>
    </Article>

    {/* Article 2 */}
    <Article num="٢" title="المادة الثانية: إخلاء المسؤولية التام والنهائي عن المركبات ومحتوياتها">
      <p className="text-slate-600 dark:text-slate-400 pr-8">
        تنعدم وتنتفي أدنى مسؤولية قانونية، مدنية أو جنائية أو تعويضية أو تضامنية، عن إدارة المنظومة ومالكها ومطوريها في الحالات الآتية على سبيل الحصر أو الشمول:
      </p>
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-10 text-[11px] sm:text-xs">
        <li>سرقة أي مركبة أو محاولة سرقتها، أو تعرضها للتلف أو الكسر أو الحريق أو الخدش أو الحوادث المرورية داخل الجراج أو على مداخله ومخارجه.</li>
        <li>فقدان أو سرقة أو تلف أي مبالغ مالية أو متعلقات شخصية أو أجهزة أو بضائع أو وثائق تترك داخل أي مركبة.</li>
        <li>أي أضرار مادية أو بشرية أو إصابات جسدية ناتجة عن الكوارث الطبيعية، القوة القاهرة، الحوادث العارضة، أو الانهيارات والحرائق والتماس الكهربائي في منشأة الجراج.</li>
      </ul>
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs font-bold text-slate-700 dark:text-slate-300">
        تقع المسؤولية المدنية والجنائية الكاملة عن أمان وسلامة وحراسة المركبات على عاتق مالك/مشغل الجراج الفعلي والقائمين عليه بموجب القوانين العامة المعمول بها.
      </p>
    </Article>

    {/* Article 3 */}
    <Article num="٣" title="المادة الثالثة: سلوك المستخدمين، صحة البيانات، والمخالفات القانونية">
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        <li>يقر مالك الجراج أو من يستخدمه من العاملين به بأنه المسؤول شخصياً وحصرياً عن صحة ومشروعية كافة البيانات المدخلة، بما في ذلك أرقام اللوحات المعدنية، أسماء المشتركين، أرقام الهواتف، وأوقات الدخول والخروج.</li>
        <li>يُحظر حظراً باتاً استخدام المنظومة في أي غرض غير مشروع، بما في ذلك إيواء أو تسهيل حركة مركبات مسروقة، أو مركبات ذات لوحات مزورة أو مطموسة، أو تخزين أي مواد يجرّمها القانون.</li>
        <li>في حال ارتكاب أي مستخدم لأي مخالفة قانونية أو جريمة أو تدليس، تقع المسؤولية القانونية الجنائية والمدنية كاملة على عاتق مرتكبها ومسؤول الجراج، وتتحصن المنظومة ومالكها بحصانة تامة من أي تبعة أو تضامن أو مشاركة.</li>
      </ul>
    </Article>

    {/* Article 4 */}
    <Article num="٤" title="المادة الرابعة: التعهد بالتعويض والحماية القضائية الشاملة للمنظومة (Indemnification)">
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        يتعهد مالك الجراج أو من يستخدمه من العاملين به بالدفاع عن مالك المنظومة ومطوريها وإدارتها وتعويضهم تعويضاً شاملاً عن أي دعاوى قضائية، بلاغات، مطالبات، خسائر، غرامات، أتعاب محاماة، أو نفقات قانونية قد تنشأ عن:
      </p>
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-10 text-[11px] sm:text-xs">
        <li>استخدامه غير المشروع أو الخاطئ للمنظومة أو بياناتها.</li>
        <li>أي نزاع مالي أو قضائي ينشأ بين إدارة الجراج ورواده أو المترددين عليه أو أي جهة حكومية أو خاصة.</li>
        <li>أي مخالفة لهذه الشروط والأحكام أو للقوانين واللوائح السارية.</li>
      </ul>
    </Article>

    {/* Article 5 */}
    <Article num="٥" title="المادة الخامسة: المعاملات المالية، الرسوم، والاشتراكات">
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        <li>المنظومة لا تتقاضى أو تحصّل أو تحتفظ بأي رسوم انتظار يدفعها قائدو المركبات للجراجات؛ وكل ما يتعلق بالتعريفة المالية ورسوم الانتظار والاشتراكات الشهرية ونزاعات التذاكر المفقودة هو علاقة مالية مباشرة ومستقلة تماماً بين قائد المركبة وإدارة الجراج دون أدنى تدخل أو التزام من جانب المنظومة.</li>
        <li>باقات الاشتراك في المنظومة هي مقابل استغلال البرمجية السحابية فقط، وتخضع لسياسات الشحن والحدود التشغيلية المعلنة دون أي حق في المطالبة بأرباح أو تعويضات تشغيلية في حال تعطل المنظومة أو إغلاق الجراج.</li>
      </ul>
    </Article>

    {/* Article 6 */}
    <Article num="٦" title="المادة السادسة: استمرارية الخدمة والأعطال التقنية">
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        تُقدم المنظومة &quot;كما هي&quot; (AS IS) دون أي ضمانات ضمنية أو صريحة لاستمرار الخدمة دون انقطاع، ولا تتحمل إدارة المنظومة أي مسؤولية عن أي أضرار مباشرة أو غير مباشرة ناتجة عن انقطاع شبكة الإنترنت، أعمال الصيانة الدورية أو الطارئة للخوادم، أو تلف أجهزة المستخدمين.
      </p>
    </Article>

    {/* Article 7 */}
    <Article num="٧" title="المادة السابعة: الإقرار الصريح، النفاذ، والاختصاص القضائي">
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        يُعد مجرد تسجيل الدخول أو استخدام هذه المنظومة أو النقر على أي من خدماتها إقراراً صريحاً ونهائياً لا رجعة فيه بقراءة هذه الشروط وفهمها والموافقة التامة عليها والالتزام ببنودها. وفي حال نشوء أي نزاع حول تفسير هذه الشروط، ينعقد الاختصاص القضائي الحصري للمحاكم المختصة بجمهورية مصر العربية وفقاً للقوانين المصرية السارية.
      </p>
    </Article>
  </>
);

const DelegateTerms: React.FC = () => (
  <>
    {/* Legal Notice Box */}
    <NoticeBox>
      باستخدامك أو تسجيلك للدخول في هذه المنظومة الإلكترونية بصفة مندوب، فإنك تقر وتوافق دون قيد أو شرط على كافة البنود والالتزامات الواردة أدناه، وتعد هذه الوثيقة عقداً قانونياً ملزماً ونهائياً لك.
    </NoticeBox>

    {/* What's in it for the delegate */}
    <div className="p-3.5 sm:p-4 rounded-2xl bg-[#16A34A]/10 border border-[#16A34A]/20 text-[#0B3D20] dark:text-[#BBF7D0]">
      <h4 className="text-sm font-black mb-1.5 flex items-center gap-2">
        <span className="w-6 h-6 rounded-lg bg-[#16A34A]/20 flex items-center justify-center text-xs">مندوب</span>
        دورك وعمولتك
      </h4>
      <p className="text-[11px] sm:text-xs opacity-90 leading-normal">
        دورك هو فتح جراجات جديدة فقط. تجديد الباقات بيبعت صاحب الجراج طلبته للإدارة مباشرة — المندوب لا يستلم طلبات تجديد ولا يتابع مبيعات الباقات. تكسب ٥٠ ج.م عن كل ٤٠٠ ج.م من إجمالي المبالغ التي يدفعها كل جراج فتحته، بشرط أن يكون التجديد مدفوعًا فعلاً. يتم دفع عمولاتك يدويًا من الإدارة.
      </p>
    </div>

    {/* Article 1 */}
    <Article num="١" title="المادة الأولى: دور المندوب وطبيعة العلاقة">
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        <li>يعمل المندوب على فتح جراجات جديدة وتسجيلها في المنظومة فقط. تجديد الباقات يتم مباشرة بين صاحب الجراج والإدارة، والمندوب لا يقدّم طلبات باقات ولا يستلم تحويلات ولا يتابع مبيعات الباقات.</li>
        <li>علاقة المندوب بالإدارة علاقة وكالة عن عمولة كما هو موضح في المادة الثانية، ولا تُعد بأي حال علاقة عمل أو وظيفة أو شراكة، ولا يستحق المندوب أي راتب أو مزايا أو تأمينات.</li>
        <li>لا يحق للمندوب التحصيل النقدي نيابة عن المنظومة أو الإدارة؛ فكل المدفوعات تكون عبر قنوات الدفع المعلنة داخل التطبيق فقط.</li>
      </ul>
    </Article>

    {/* Article 2 */}
    <Article num="٢" title="المادة الثانية: العمولة والتسوية">
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        <li>تستحق العمولة (٥٠ ج.م) عن كل ٤٠٠ ج.م من إجمالي المبالغ التي دفعها فعلياً وتُقبل في المنظومة كل جراج فتحته أنت فقط — الجراجات التي فتحتها الإدارة أو مندوب آخر لا تحسب لك أي عمولة.</li>
        <li>تُسوى العمولات يدوياً من الإدارة دورياً، ولا تنشأ أي مطالبة أخرى عن العمولة ولا أي حقوق على إيرادات الجراج أو المنظومة.</li>
        <li>لا تُحتسب العمولة عن دفعات ملغاة أو غير صحيحة.</li>
      </ul>
    </Article>

    {/* Article 3 */}
    <Article num="٣" title="المادة الثالثة: صحة البيانات والمخالفات القانونية">
      <ul className="list-disc list-inside space-y-1 text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        <li>المندوب مسؤول شخصياً وحصرياً عن صحة ومشروعية كافة البيانات التي يدخلها عند إنشاء الجراجات (أسماء الجراجات، العناوين، أرقام الهواتف، وبيانات التواصل).</li>
        <li>يُحظر حظراً باتاً استخدام المنظومة في أي غرض غير مشروع، وتقع المسؤولية القانونية الجنائية والمدنية كاملة عن أي مخالفة أو جريمة أو تدليس على عاتق مرتكبها، وتتحصن المنظومة ومالكها بحصانة تامة من أي تبعة أو تضامن.</li>
      </ul>
    </Article>

    {/* Article 4 */}
    <Article num="٤" title="المادة الرابعة: التعهد بالتعويض وحماية المنظومة (Indemnification)">
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        يتعهد المندوب بالدفاع عن مالك المنظومة ومطوريها وإدارتها وتعويضهم تعويضاً شاملاً عن أي دعاوى قضائية، بلاغات، مطالبات، خسائر، غرامات، أتعاب محاماة، أو نفقات قانونية قد تنشأ عن استخدام المندوب غير المشروع أو الخاطئ للمنظومة أو بياناتها، أو أي مخالفة لهذه الشروط أو للقوانين السارية.
      </p>
    </Article>

    {/* Article 5 */}
    <Article num="٥" title="المادة الخامسة: الخدمة، الإقرار الصريح، والاختصاص القضائي">
      <p className="text-slate-600 dark:text-slate-400 pr-8 text-[11px] sm:text-xs">
        تُقدم المنظومة &quot;كما هي&quot; دون أي ضمانات لاستمرار الخدمة دون انقطاع، ولا يترتب على أي عطل أو انقطاع أي التزام تعويضي على الإدارة. ويُعد مجرد تسجيل الدخول أو استخدام المنظومة إقراراً صريحاً ونهائياً لا رجعة فيه بقراءة هذه الشروط والموافقة التامة عليها، وينعقد الاختصاص القضائي الحصري للمحاكم المختصة بجمهورية مصر العربية وفقاً للقوانين المصرية السارية.
      </p>
    </Article>
  </>
);
