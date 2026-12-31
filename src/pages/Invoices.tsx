import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Eye, Send, Download, CheckCircle, AlertTriangle, X, FileText, Plus, Trash2,
  ChevronUp, ChevronDown, Pencil, ChevronLeft, ChevronRight, Filter, Bell,
  Check,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '../lib/supabase';
import { getSettings } from '../lib/settings';
import { clientDisplayName } from '../lib/clientHelpers';
import { useAuth } from '../context/AuthContext';
import { checkVies, isEuCountry, shouldUseReverseCharge } from '../lib/vies';
import { recalculateInvoiceStatus } from '../lib/invoiceStatus';
import { markMonthlyGenStarted, monthlyGenLockRemaining } from '../lib/monthlyGenLock';
import {
  calculateInvoiceTotals,
  formatCurrency,
  formatDate,
  calculateDueDate,
  getItalianMonth,
} from '../lib/invoiceCalculations';
import { generateInvoicePDF } from '../lib/pdfGenerator';
import { VAT_EXCEPTION_TEXTS, VAT_EXCEPTION_CUSTOM_ID, VAT_EXCEPTION_NONE_ID, findVatExceptionByFull } from '../lib/constants';
import { resolveVariables, resolveUnitPrice } from '../lib/invoiceVariables';
import ReminderConfirmModal, { REMINDER_LEVEL_NAMES, REMINDER_BUTTON_COLORS } from '../components/reminders/ReminderConfirmModal';
import ReminderHistoryPopover from '../components/reminders/ReminderHistoryPopover';
import { useSendReminder } from '../hooks/useReminders';
import { useActionLock } from '../hooks/useActionLock';
import Select from '../components/ui/Select';
import type {
  Language, InvoiceRecord, InvoiceStatus, InvoiceType,
  InvoiceItem, Client, Vehicle, Settings, Payment, InvoiceCode,
  InvoiceTemplate, PaymentReminder,
} from '../types';

interface InvoicesProps {
  t: (key: string) => string;
  language: Language;
}

// ---- badge helpers ----

const STATUS_STYLES: Record<InvoiceStatus, string> = {
  draft: 'bg-gray-100 text-gray-600',
  confirmed: 'bg-blue-100 text-blue-700',
  sent: 'bg-amber-100 text-amber-700',
  paid: 'bg-accent-soft text-primary',
  cancelled: 'bg-red-100 text-red-600 line-through',
};

const TYPE_STYLES: Record<InvoiceType, string> = {
  monthly_rent: 'bg-primary/10 text-primary',
  deposit: 'bg-purple-100 text-purple-700',
  penalties: 'bg-red-100 text-red-600',
  insurance: 'bg-sky-100 text-sky-700',
  damage: 'bg-orange-100 text-orange-700',
  other: 'bg-gray-100 text-gray-600',
};

function StatusBadge({ status, t }: { status: InvoiceStatus; t: (k: string) => string }) {
  return (
    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${STATUS_STYLES[status]}`}>
      {t(`inv.status_${status}`)}
    </span>
  );
}

function TypeBadge({ type, t }: { type: InvoiceType; t: (k: string) => string }) {
  return (
    <span className={`px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${TYPE_STYLES[type]}`}>
      {t(`inv.type_${type}`)}
    </span>
  );
}

function SelectFilter({ value, onChange, children }: {
  value: string | number;
  onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="relative inline-flex">
      <select
        value={value}
        onChange={onChange}
        className="appearance-none bg-white border border-accent-muted rounded-lg pl-3 pr-7 py-1.5 text-sm text-text-dark focus:outline-none focus:border-primary cursor-pointer hover:border-primary transition-colors"
      >
        {children}
      </select>
      <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-text-muted" size={13} />
    </div>
  );
}

// ---- form types ----

interface FormItem {
  id: string;
  code: string;
  description: string;
  quantity: number;
  unit_price: number;
  line_type: 'item' | 'text' | 'space' | 'subtotal';
  show_translation: boolean;
  // Client-side only marker (not persisted) — identifies the two auto-generated
  // vehicle lines (name + plate) on non-monthly-rent invoices, so they get
  // replaced rather than duplicated when the vehicle changes.
  isAutoVehicleLine?: boolean;
}

// Vehicle name + "TARGA {plate}" lines auto-prepended to non-monthly-rent
// invoices (monthly_rent gets the vehicle from its template instead).
function buildVehicleLines(vehicle: Vehicle): FormItem[] {
  const lines: FormItem[] = [];
  if (vehicle.vehicle_name) {
    lines.push({
      id: newItemId(),
      code: '',
      description: vehicle.vehicle_name,
      quantity: 1,
      unit_price: 0,
      line_type: 'text',
      show_translation: true,
      isAutoVehicleLine: true,
    });
  }
  if (vehicle.registration_number) {
    lines.push({
      id: newItemId(),
      code: '',
      description: `TARGA ${vehicle.registration_number}`,
      quantity: 1,
      unit_price: 0,
      line_type: 'text',
      show_translation: true,
      isAutoVehicleLine: true,
    });
  }
  return lines;
}

interface FormSchedule {
  id: string;
  due_date: string;
  amount: number;
}

interface ManualForm {
  invoiceNumber: string;
  invoiceDate: string;
  invoiceType: InvoiceType;
  servicePeriod: string;
  clientId: string;
  vehicleId: string;
  isReverseCharge: boolean;
  rcManualOff: boolean;
  vatOverride: boolean;
  vatExceptionId: string | null;
  vatExceptionCustomText: string | null;
  viesStatus: 'idle' | 'checking' | 'valid' | 'invalid' | 'unavailable' | 'not_applicable';
  viesCode: string;
  dueDate: string;
  notes: string;
  items: FormItem[];
  usePaymentSchedule: boolean;
  paymentSchedules: FormSchedule[];
  inputLanguage: 'IT' | 'SL';
}

// Today as YYYY-MM-DD in local time (toISOString() is UTC, so shortly after
// midnight it would still return yesterday, i.e. the old year on 1 January).
function todayLocalISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Year used for invoice numbering: always the year of the invoice date.
// Returns null for an empty or half-typed date (e.g. "0202-01-01").
function getInvoiceYear(invoiceDate: string): number | null {
  const m = /^(20\d{2})-\d{2}-\d{2}$/.exec(invoiceDate);
  return m ? Number(m[1]) : null;
}

const BLANK_FORM: ManualForm = {
  invoiceNumber: '',
  invoiceDate: new Date().toISOString().split('T')[0],
  invoiceType: 'monthly_rent',
  servicePeriod: '',
  clientId: '',
  vehicleId: '',
  isReverseCharge: false,
  rcManualOff: false,
  vatOverride: false,
  vatExceptionId: null,
  vatExceptionCustomText: null,
  viesStatus: 'idle',
  viesCode: '',
  dueDate: '',
  notes: '',
  items: [],
  usePaymentSchedule: false,
  paymentSchedules: [],
  inputLanguage: 'IT',
};

const PAGE_SIZE = 50;

const INVOICE_TYPES: InvoiceType[] = [
  'monthly_rent', 'deposit', 'penalties', 'insurance', 'damage', 'other',
];

const INVOICE_STATUSES: InvoiceStatus[] = [
  'draft', 'confirmed', 'sent', 'paid', 'cancelled',
];

const MONTHS = [
  'Januar', 'Februar', 'Marec', 'April', 'Maj', 'Junij',
  'Julij', 'Avgust', 'September', 'Oktober', 'November', 'December',
];

function newItemId() {
  return `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function isMobileAndroid(): boolean {
  return /Android/i.test(navigator.userAgent);
}

function isIOS(): boolean {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}


function MobilePdfFallback({ pdfUrl, t }: { pdfUrl: string; t: (k: string) => string }) {
  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      height: '300px',
      gap: '20px',
      background: '#f8faf8',
      borderRadius: '8px',
      border: '1px solid #d4ead9',
    }}>
      <FileText size={56} strokeWidth={1.2} color="#1a4731" />
      <p style={{ color: '#6b8f75', textAlign: 'center', fontSize: '14px', margin: '0 24px' }}>
        {t('inv.preview_android_note')}
      </p>
      <a
        href={pdfUrl}
        download="Fattura.pdf"
        style={{
          background: '#1a4731',
          color: 'white',
          padding: '12px 28px',
          borderRadius: '8px',
          textDecoration: 'none',
          fontSize: '14px',
          fontWeight: '600',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
        }}
      >
        <Download size={16} strokeWidth={1.5} />
        {t('inv.download')}
      </a>
    </div>
  );
}

function PdfPreviewContent({ pdfUrl, t }: { pdfUrl: string; t: (k: string) => string }) {
  if (isMobileAndroid() || isIOS()) {
    return <MobilePdfFallback pdfUrl={pdfUrl} t={t} />;
  }

  return (
    <object
      data={pdfUrl}
      type="application/pdf"
      style={{ width: '100%', height: '65vh', border: 'none', borderRadius: '8px' }}
    >
      <div style={{ textAlign: 'center', padding: '40px' }}>
        <p>{t('inv.preview_not_supported')}</p>
        <a href={pdfUrl} download style={{ color: '#1a4731' }}>
          {t('inv.download')}
        </a>
      </div>
    </object>
  );
}

// ---- MarkAsPaidModal ----

interface PaymentFormData {
  amount: number;
  payment_date: string;
  method: string;
  notes: string;
}

const PAYMENT_METHODS = [
  'BANCNO NAKAZILO / BONIFICO BANCARIO',
  'GOTOVINA / CONTANTI',
  'KREDITNA KARTICA / CARTA DI CREDITO',
  'PAYPAL',
  'DRUGO / ALTRO',
];

function MarkAsPaidModal({
  invoice,
  t,
  onClose,
  onConfirm,
}: {
  invoice: InvoiceRecord;
  t: (k: string) => string;
  onClose: () => void;
  onConfirm: (data: PaymentFormData) => void;
}) {
  const today = new Date().toISOString().split('T')[0];
  const [form, setForm] = useState<PaymentFormData>({
    amount: invoice.total,
    payment_date: today,
    method: PAYMENT_METHODS[0],
    notes: '',
  });

  const isPartial = form.amount < invoice.total;

  useEffect(() => {
    const handle = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handle);
    return () => document.removeEventListener('keydown', handle);
  }, [onClose]);

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-10 shadow-2xl w-full max-w-md animate-slideIn"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-accent-soft">
          <h3 className="font-semibold text-text-dark text-sm">{t('pay.modal_title')}</h3>
          <button onClick={onClose} className="p-1.5 rounded hover:bg-accent-soft text-text-muted">
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4">
          {/* Amount */}
          <div>
            <label className="label">{t('pay.amount_label')}</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-sm font-medium">€</span>
              <input
                type="number"
                step="0.01"
                min="0"
                className="input-field pl-7"
                value={form.amount}
                onChange={(e) => setForm((f) => ({ ...f, amount: parseFloat(e.target.value) || 0 }))}
              />
            </div>
            <p className="text-xs text-text-muted mt-1">
              {t('pay.invoice_amount_note')}: € {formatCurrency(invoice.total)}
            </p>
            {isPartial && (
              <p className="text-xs text-amber-600 font-medium mt-1 flex items-center gap-1">
                <AlertTriangle size={12} strokeWidth={1.8} />
                {t('pay.partial_warning')}
              </p>
            )}
          </div>

          {/* Date */}
          <div>
            <label className="label">{t('pay.date_label')}</label>
            <input
              type="date"
              className="input-field"
              value={form.payment_date}
              onChange={(e) => setForm((f) => ({ ...f, payment_date: e.target.value }))}
            />
          </div>

          {/* Method */}
          <div>
            <label className="label">{t('pay.method_label')}</label>
            <div className="relative">
              <select
                className="appearance-none input-field pr-8 cursor-pointer"
                value={form.method}
                onChange={(e) => setForm((f) => ({ ...f, method: e.target.value }))}
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-text-muted" size={14} />
            </div>
          </div>

          {/* Notes */}
          <div>
            <label className="label">{t('pay.notes_label')}</label>
            <textarea
              className="input-field resize-none w-full"
              rows={2}
              value={form.notes}
              onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-accent-soft">
          <button onClick={onClose} className="btn-secondary text-sm">{t('pay.cancel_btn')}</button>
          <button onClick={() => onConfirm(form)} className="btn-primary text-sm">{t('pay.confirm_btn')}</button>
        </div>
      </div>
    </div>
  );
}

// ---- CodeInput with autocomplete from invoice_codes ----

function CodeInput({ value, onChange, onCodeSelect, codes }: {
  value: string;
  onChange: (val: string) => void;
  onCodeSelect: (code: InvoiceCode) => void;
  codes: InvoiceCode[];
}) {
  const [showDropdown, setShowDropdown] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0 });

  const filtered = value.length > 0
    ? codes.filter(c =>
        c.code.toLowerCase().includes(value.toLowerCase()) ||
        c.description_it.toLowerCase().includes(value.toLowerCase())
      )
    : codes;

  function updateDropdownPos() {
    if (inputRef.current) {
      const rect = inputRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom + 4, left: rect.left });
    }
  }

  useEffect(() => {
    function handleScroll(e: Event) {
      if (dropdownRef.current && dropdownRef.current.contains(e.target as Node)) return;
      setShowDropdown(false);
    }
    window.addEventListener('scroll', handleScroll, true);
    return () => window.removeEventListener('scroll', handleScroll, true);
  }, []);

  return (
    <div style={{ position: 'relative' }}>
      <input
        ref={inputRef}
        value={value}
        onChange={e => { onChange(e.target.value); updateDropdownPos(); setShowDropdown(true); }}
        onFocus={() => { updateDropdownPos(); setShowDropdown(true); }}
        onBlur={() => setTimeout(() => setShowDropdown(false), 150)}
        maxLength={20}
        placeholder="npr. NV01"
        style={{
          width: '80px',
          padding: '4px 8px',
          border: '1px solid #a8d4b3',
          borderRadius: '6px',
          fontSize: '12px',
        }}
      />
      {showDropdown && filtered.length > 0 && (
        <div ref={dropdownRef} style={{
          position: 'fixed',
          top: dropdownPos.top,
          left: dropdownPos.left,
          zIndex: 9999,
          background: 'white',
          border: '1px solid #a8d4b3',
          borderRadius: '8px',
          boxShadow: '0 8px 24px rgba(0,0,0,0.15)',
          minWidth: '300px',
          maxHeight: '240px',
          overflowY: 'auto',
        }}>
          {filtered.map(code => (
            <div
              key={code.code}
              onMouseDown={() => { onCodeSelect(code); setShowDropdown(false); }}
              style={{
                padding: '8px 12px',
                cursor: 'pointer',
                fontSize: '12px',
                borderBottom: '1px solid #f0f0f0',
              }}
              onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = '#f0fdf4'}
              onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'white'}
            >
              <span style={{ fontWeight: '700', color: '#1a4731', fontFamily: 'monospace' }}>
                {code.code}
              </span>
              <span style={{ color: '#6b8f75', marginLeft: '8px' }}>
                {code.description_it}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- main component ----

export default function Invoices({ t, language }: InvoicesProps) {
  const currentYear = new Date().getFullYear();
  const currentMonth = new Date().getMonth() + 1;
  const { username } = useAuth();

  // data
  const [invoices, setInvoices] = useState<InvoiceRecord[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [loading, setLoading] = useState(true);

  // filters
  const [filterYear, setFilterYear] = useState(currentYear);
  const [filterMonth, setFilterMonth] = useState<number | ''>('');
  const [filterStatus, setFilterStatus] = useState<InvoiceStatus | 'all'>('all');
  const [filterType, setFilterType] = useState<InvoiceType | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);

  // pagination
  const [currentPage, setCurrentPage] = useState(1);

  // monthly generation
  const [showGenerateConfirm, setShowGenerateConfirm] = useState(false);
  const [generating, setGenerating] = useState(false);
  const { withLock: withMonthlyGenLock } = useActionLock();
  const [generateResults, setGenerateResults] = useState<{
    created: number; skipped: number; errors: number; period: string;
  } | null>(null);
  const [genMonth, setGenMonth] = useState(currentMonth);
  const [genYear, setGenYear] = useState(currentYear);
  const [invoiceDate, setInvoiceDate] = useState(new Date().toISOString().split('T')[0]);
  const [billingMonth, setBillingMonth] = useState<number>(new Date().getMonth() + 1);
  const [billingYear, setBillingYear] = useState<number>(new Date().getFullYear());
  const [genDueDateMode, setGenDueDateMode] = useState<'default' | 'custom'>('default');
  const [genCustomDueDate, setGenCustomDueDate] = useState('');
  const [genDueDays, setGenDueDays] = useState(14);

  // preview
  const [previewInvoice, setPreviewInvoice] = useState<InvoiceRecord | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [previewPayments, setPreviewPayments] = useState<Payment[]>([]);

  // send
  const [sendTarget, setSendTarget] = useState<InvoiceRecord | null>(null);
  const [sending, setSending] = useState(false);

  // cancel
  const [cancelTarget, setCancelTarget] = useState<InvoiceRecord | null>(null);
  const [cancelIsLastInvoice, setCancelIsLastInvoice] = useState(false);

  // mark paid modal
  const [markPaidTarget, setMarkPaidTarget] = useState<InvoiceRecord | null>(null);

  // manual form
  const [showManualForm, setShowManualForm] = useState(false);
  const [formStep, setFormStep] = useState(1);
  const [form, setForm] = useState<ManualForm>(BLANK_FORM);
  const [filteredVehicles, setFilteredVehicles] = useState<Vehicle[]>([]);
  const [clientError, setClientError] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [formPdfLoading, setFormPdfLoading] = useState(false);
  const [invoiceCodes, setInvoiceCodes] = useState<InvoiceCode[]>([]);
  const viesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Incremented to discard the result of a VIES check that is still in flight
  const viesRequestRef = useRef(0);
  // Foreign EU client without a VIES answer and without a manual VAT choice
  const vatUndecided =
    (form.viesStatus === 'checking' || form.viesStatus === 'unavailable') &&
    !form.isReverseCharge && !form.rcManualOff && !form.vatOverride;

  // inline DDV (VAT) override editing in step 1
  const [vatEditing, setVatEditing] = useState(false);
  const [vatDraftMode, setVatDraftMode] = useState<'rc' | 'full' | 'zero'>('full');
  const [vatDraftExceptionId, setVatDraftExceptionId] = useState<string | null>(null);
  const [vatDraftCustomText, setVatDraftCustomText] = useState('');

  // invoice number: peeked on open (no increment), reserved on save (increments counter)
  const [peekedInvoiceNum, setPeekedInvoiceNum] = useState('');
  const [invoiceNumReserved, setInvoiceNumReserved] = useState(false);
  const [reservedInvoiceNum, setReservedInvoiceNum] = useState('');
  const [reservedInvoiceSeq, setReservedInvoiceSeq] = useState(0);
  const [reservedInvoiceYear, setReservedInvoiceYear] = useState<number | null>(null);
  const formInvoiceYear = getInvoiceYear(form.invoiceDate);
  // A reserved number is only valid for the year it was reserved in
  const hasReservedNum = invoiceNumReserved && reservedInvoiceYear === formInvoiceYear;

  // edit mode
  const [editMode, setEditMode] = useState(false);
  const [editingInvoice, setEditingInvoice] = useState<InvoiceRecord | null>(null);

  // leave confirmation
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);

  // reminders
  const [allReminders, setAllReminders] = useState<PaymentReminder[]>([]);
  const [reminderTarget, setReminderTarget] = useState<InvoiceRecord | null>(null);
  const [reminderLevelTarget, setReminderLevelTarget] = useState(1);
  const { sendReminder, sending: sendingReminder } = useSendReminder();

  // Keep the button locked if generation was started elsewhere less than a minute ago
  useEffect(() => {
    const remaining = monthlyGenLockRemaining();
    if (remaining === 0) return;
    setGenerating(true);
    const timer = setTimeout(() => setGenerating(false), remaining);
    return () => clearTimeout(timer);
  }, []);

  // Remove spinner arrows from price inputs
  useEffect(() => {
    const style = document.createElement('style');
    style.textContent = `.no-spinner::-webkit-inner-spin-button,.no-spinner::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}.no-spinner{-moz-appearance:textfield;appearance:textfield}`;
    document.head.appendChild(style);
    return () => { document.head.removeChild(style); };
  }, []);

  // ---- fetch ----

  const fetchInvoices = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('invoices')
        .select(`
          *,
          client:clients(id, company_name, company_name_additional, email, country, tax_number, is_vat_payer),
          vehicle:vehicles(id, registration_number, vehicle_name, contract_number, lease_start_date)
        `)
        .order('invoice_sequence', { ascending: false });

      if (error) throw error;
      setInvoices((data as InvoiceRecord[]) || []);
    } catch {
      toast.error(t('error.fetch_failed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const fetchClientsAndVehicles = useCallback(async () => {
    try {
      const [{ data: clientData }, { data: vehicleData }] = await Promise.all([
        supabase
          .from('clients')
          .select('id, company_name, company_name_additional, email, phone, address, postal_code, city, country, tax_number, registration_number, is_vat_payer')
          .eq('is_client', true)
          .order('company_name', { ascending: true, nullsFirst: false }),
        supabase.from('vehicles').select('*, client:clients(id, company_name, company_name_additional, email, country, tax_number, is_vat_payer)').order('registration_number'),
      ]);
      setClients((clientData as Client[]) || []);
      setVehicles((vehicleData as Vehicle[]) || []);
    } catch {
      // non-critical
    }
  }, []);

  const fetchAllReminders = useCallback(async () => {
    try {
      const { data } = await supabase
        .from('payment_reminders')
        .select('*')
        .order('sent_at', { ascending: true });
      setAllReminders((data as PaymentReminder[]) || []);
    } catch {
      // non-critical
    }
  }, []);

  const remindersByInvoice = useMemo(() => {
    const map = new Map<string, PaymentReminder[]>();
    for (const r of allReminders) {
      const list = map.get(r.invoice_id) ?? [];
      list.push(r);
      map.set(r.invoice_id, list);
    }
    return map;
  }, [allReminders]);

  useEffect(() => {
    fetchInvoices();
    fetchClientsAndVehicles();
    fetchAllReminders();
  }, [fetchInvoices, fetchClientsAndVehicles, fetchAllReminders]);

  // Read URL params on mount and apply filters (e.g. after navigating from Dashboard results)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('status');
    const month = params.get('month');
    const year = params.get('year');
    if (status) setFilterStatus(status as InvoiceStatus | 'all');
    if (month) setFilterMonth(parseInt(month));
    if (year) setFilterYear(parseInt(year));
  }, []);

  // Escape key handler for manual form modal
  useEffect(() => {
    if (!showManualForm) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') handleAttemptClose();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showManualForm, form.clientId, form.items]);

  // Reset to page 1 when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [filterStatus, filterMonth, filterYear, filterType, searchQuery]);

  // ---- filter ----

  const filtered = invoices.filter((inv) => {
    if (inv.invoice_year !== filterYear) return false;
    if (filterMonth !== '' && inv.billing_month !== filterMonth) return false;
    if (filterStatus !== 'all' && inv.status !== filterStatus) return false;
    if (filterType !== 'all' && inv.invoice_type !== filterType) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const clientName = inv.client ? clientDisplayName(inv.client as Client).toLowerCase() : '';
      const reg = inv.vehicle?.registration_number?.toLowerCase() || '';
      const num = inv.invoice_number.toLowerCase();
      if (!clientName.includes(q) && !reg.includes(q) && !num.includes(q)) return false;
    }
    return true;
  });

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const paginatedInvoices = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  // ---- KPI ----

  const thisMonthInvoices = invoices.filter(
    (inv) => inv.invoice_year === currentYear && inv.billing_month === currentMonth
  );
  const kpiTotal = thisMonthInvoices.reduce((s, i) => s + i.total, 0);
  const kpiPending = invoices
    .filter((i) => i.status === 'sent' || i.status === 'confirmed')
    .reduce((s, i) => s + i.total, 0);
  const kpiPaid = invoices
    .filter((i) => i.status === 'paid' && i.invoice_year === currentYear)
    .reduce((s, i) => s + i.total, 0);

  // ---- monthly generation ----

  async function handleGenerateMonthlyClick() {
    const settings = await getSettings();
    if (!settings?.n8n_monthly_webhook_url) {
      toast.error(t('inv.webhook_not_configured'));
      return;
    }
    // Refresh defaults on open, the tab may have been left open since last month/year
    setGenMonth(new Date().getMonth() + 1);
    setGenYear(new Date().getFullYear());
    setInvoiceDate(todayLocalISO());
    setGenDueDays(settings.payment_due_days ?? 14);
    setGenDueDateMode('default');
    setGenCustomDueDate('');
    setShowGenerateConfirm(true);
  }

  async function handleGenerateMonthly() {
    await withMonthlyGenLock(async () => {
      if (monthlyGenLockRemaining() > 0) {
        toast.error(t('inv.generate_in_progress'));
        return;
      }
      markMonthlyGenStarted();
      const startedAt = Date.now();
      setGenerating(true);
      const settings = await getSettings();
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 60000);
      try {
        const response = await fetch(settings.n8n_monthly_webhook_url!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            month: genMonth,
            year: genYear,
            invoice_date: invoiceDate,
            due_date: genDueDateMode === 'custom' ? genCustomDueDate : genDefaultDueDate,
            triggered_by: username || 'App',
          }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (!response.ok) throw new Error(`Webhook error: ${response.status}`);
        const result = await response.json();
        setShowGenerateConfirm(false);
        setGenerateResults({
          created: result.created || 0,
          skipped: result.skipped || 0,
          errors: result.errors || 0,
          period: result.period || `${MONTHS[genMonth - 1]} ${genYear}`,
        });
        await fetchInvoices();
      } catch (err: unknown) {
        clearTimeout(timeoutId);
        if (err instanceof Error && err.name === 'AbortError') {
          toast.error(
            'Generiranje traja dlje kot pričakovano. Preveri stran Računi čez minuto. / ' +
            'La generazione sta impiegando più tempo del previsto. Controlla la pagina Fatture tra un minuto.'
          );
        } else {
          toast.error(t('error.generate_failed'));
        }
      } finally {
        const elapsed = Date.now() - startedAt;
        const minLockMs = 60000;
        if (elapsed < minLockMs) {
          await new Promise((resolve) => setTimeout(resolve, minLockMs - elapsed));
        }
        setGenerating(false);
      }
    });
  }



  // ---- shared: fetch full invoice with all relations ----

  async function fetchFullInvoice(invoiceId: string): Promise<InvoiceRecord> {
    const { data, error } = await supabase
      .from('invoices')
      .select(`
        *,
        client:clients(
          id,
          company_name,
          company_name_additional,
          email,
          phone,
          address,
          postal_code,
          city,
          country,
          tax_number,
          registration_number,
          is_vat_payer
        ),
        vehicle:vehicles(
          id,
          registration_number,
          vehicle_name,
          lease_start_date
        ),
        items:invoice_items(*),
        payment_schedules:invoice_payment_schedules(*)
      `)
      .eq('id', invoiceId)
      .single();
    if (error || !data) throw new Error('Could not load invoice data');
    const fullInvoice = data as unknown as InvoiceRecord;
    if (fullInvoice.items) {
      fullInvoice.items.sort((a, b) => a.sort_order - b.sort_order);
    }
    if (fullInvoice.payment_schedules) {
      fullInvoice.payment_schedules.sort((a, b) =>
        new Date(a.due_date).getTime() - new Date(b.due_date).getTime()
      );
    }
    return fullInvoice;
  }


  // ---- preview ----

  function openPdfPreview(pdfUrl: string): boolean {
    const ua = navigator.userAgent;
    const isAndroidChrome = /Android/i.test(ua) &&
                            /Chrome/i.test(ua) &&
                            !/EdgA|OPR|Opera/i.test(ua);
    const isAppleMobile = /iPhone|iPad|iPod/i.test(ua);
    if (isAndroidChrome || isAppleMobile) {
      window.open(pdfUrl, '_blank');
      return true;
    }
    setPdfPreviewUrl(pdfUrl);
    return false;
  }

  async function openPreview(invoice: InvoiceRecord) {
    setPreviewInvoice(invoice);
    setPdfPreviewUrl(null);
    setPdfLoading(true);
    setPreviewPayments([]);
    try {
      const full = await fetchFullInvoice(invoice.id);
      const settings = await getSettings();
      const { data: codes } = await supabase.from('invoice_codes').select('*');
      const blob = await generateInvoicePDF(full, settings, (codes as InvoiceCode[]) || undefined);
      const url = URL.createObjectURL(blob);
      if (openPdfPreview(url)) {
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        setPreviewInvoice(null);
        return;
      }
    } catch {
      toast.error(t('error.pdf_failed'));
    } finally {
      setPdfLoading(false);
    }
    // Fetch payment history (non-blocking)
    supabase
      .from('payments')
      .select('*')
      .eq('invoice_id', invoice.id)
      .order('payment_date', { ascending: false })
      .then(({ data }) => setPreviewPayments((data as Payment[]) || []));
  }

  function closePreview() {
    if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    setPdfPreviewUrl(null);
    setPreviewInvoice(null);
    setPreviewPayments([]);
  }

  // ---- download ----

  async function handleDownload(invoice: InvoiceRecord) {
    try {
      // Always fetch fresh full invoice data so client/vehicle relations are complete
      const full = await fetchFullInvoice(invoice.id);
      const settings = await getSettings();
      const { data: codes } = await supabase.from('invoice_codes').select('*');
      const blob = await generateInvoicePDF(full, settings, (codes as InvoiceCode[]) || undefined);
      const filename = `Fattura_${invoice.invoice_number.replace('/', '-')}.pdf`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error(t('error.pdf_failed'));
    }
  }

  // ---- confirm invoice ----

  async function handleConfirm(invoice: InvoiceRecord) {
    try {
      await supabase
        .from('invoices')
        .update({ status: 'confirmed', updated_at: new Date().toISOString() })
        .eq('id', invoice.id);
      setInvoices((prev) =>
        prev.map((i) => (i.id === invoice.id ? { ...i, status: 'confirmed' } : i))
      );
      if (previewInvoice?.id === invoice.id) setPreviewInvoice({ ...invoice, status: 'confirmed' });
      toast.success(t('inv.confirm'));
    } catch {
      toast.error(t('error.save_failed'));
    }
  }

  // ---- send ----

  async function sendInvoiceById(invoiceId: string) {
    const settings = await getSettings();

    if (!settings?.n8n_webhook_url) {
      toast.error('N8N Webhook URL non configurato / N8N Webhook URL ni nastavljen');
      return;
    }

    // Fetch fresh full invoice data so client/vehicle relations are complete
    const full = await fetchFullInvoice(invoiceId);

    // Generate & upload PDF
    const { data: codes } = await supabase.from('invoice_codes').select('*');
    const pdfBlob = await generateInvoicePDF(full, settings, (codes as InvoiceCode[]) || undefined);
    const pdfPath = `invoices/${full.invoice_year}/${full.invoice_number.replace('/', '-')}.pdf`;

    const { error: uploadError } = await supabase.storage
      .from('invoice-pdfs')
      .upload(pdfPath, pdfBlob, { contentType: 'application/pdf', upsert: true });
    if (uploadError) throw uploadError;

    // Generate signed URL (1 hour — enough for n8n to download)
    const { data: signedUrlData, error: signedUrlError } = await supabase.storage
      .from('invoice-pdfs')
      .createSignedUrl(pdfPath, 3600);
    if (signedUrlError || !signedUrlData) throw new Error('Could not generate signed URL');
    const freshPdfUrl = signedUrlData.signedUrl;

    // Store both the path (permanent) and the signed URL (for display)
    await supabase.from('invoices').update({ pdf_path: pdfPath, pdf_url: freshPdfUrl }).eq('id', invoiceId);

    // Call n8n webhook
    if (!settings.n8n_webhook_url.includes('YOUR_WEBHOOK')) {
      const clientName = full.client ? clientDisplayName(full.client as Client) : '';
      const payload = {
        invoice_id: full.id,
        invoice_number: full.invoice_number,
        pdf_path: pdfPath, // storage path — n8n generates its own signed URL
        client_email: full.client?.email,
        client_name: clientName,
        vehicle_name: full.vehicle?.vehicle_name ?? '',
        registration_number: full.vehicle?.registration_number ?? '',
        total_amount: full.total,
        due_date: full.due_date ? formatDate(full.due_date) : '',
        language: full.language ?? 'it',
        service_period: full.service_period ?? '',
      };
      try {
        const response = await fetch(settings.n8n_webhook_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          throw new Error(`Webhook failed: ${response.status}`);
        }
      } catch (error) {
        console.error('Webhook error:', error);
        toast.error('Errore invio / Napaka pošiljanja: ' + (error as Error).message);
        throw error;
      }
    }

    await supabase.from('invoices').update({
      status: 'sent',
      sent_at: new Date().toISOString(),
      sent_to_email: (full as InvoiceRecord).client?.email || null,
    }).eq('id', invoiceId);

    setInvoices((prev) =>
      prev.map((i) => (i.id === invoiceId ? { ...i, status: 'sent', pdf_path: pdfPath, pdf_url: freshPdfUrl } : i))
    );
  }

  async function handleSend() {
    if (!sendTarget) return;
    setSending(true);
    try {
      await sendInvoiceById(sendTarget.id);
      setSendTarget(null);
      toast.success(`${t('inv.send')} ✓`);
    } catch {
      toast.error(t('error.save_failed'));
    } finally {
      setSending(false);
    }
  }

  // ---- mark paid ----

  async function handleConfirmPayment(data: PaymentFormData, invoice: InvoiceRecord) {
    const isPartial = data.amount < invoice.total;
    try {
      const { error: payErr } = await supabase.from('payments').insert({
        invoice_id: invoice.id,
        client_id: invoice.client_id,
        amount: data.amount,
        payment_date: data.payment_date,
        method: data.method,
        confirmed: true,
        notes: data.notes || null,
        invoice_amount: invoice.total,
        is_partial: isPartial,
        created_by: username,
      });
      if (payErr) { console.error('payments insert error:', payErr); throw payErr; }

      // Status from the sum of all payments (null = draft/cancelled, left untouched)
      const newStatus = await recalculateInvoiceStatus(invoice.id);
      if (newStatus) {
        const { error: invErr } = await supabase
          .from('invoices')
          .update({
            paid_at: newStatus === 'paid' ? new Date().toISOString() : null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', invoice.id);
        if (invErr) { console.error('invoices update error:', invErr); throw invErr; }

        setInvoices((prev) =>
          prev.map((i) => (i.id === invoice.id ? { ...i, status: newStatus } : i))
        );
      }
      setMarkPaidTarget(null);

      if (newStatus !== 'paid') {
        toast.success('Delno plačilo zabeleženo / Pagamento parziale registrato');
      } else {
        toast.success('Plačilo potrjeno / Pagamento confermato');
      }
    } catch {
      toast.error(t('error.save_failed'));
    }
  }

  // ---- cancel / delete ----

  // Only the invoice with the highest number of its year may be deleted.
  // Cancelled invoices count too: they keep their number, so moving the
  // counter below them would issue that number twice.
  async function isLastInvoiceOfYear(invoice: InvoiceRecord): Promise<boolean> {
    const { data: lastInvoice } = await supabase
      .from('invoices')
      .select('id')
      .eq('invoice_year', invoice.invoice_year)
      .order('invoice_sequence', { ascending: false })
      .limit(1)
      .single();
    return lastInvoice?.id === invoice.id;
  }

  async function openCancelModal(invoice: InvoiceRecord) {
    try {
      setCancelIsLastInvoice(await isLastInvoiceOfYear(invoice));
    } catch {
      setCancelIsLastInvoice(false);
    }
    setCancelTarget(invoice);
  }

  async function handleCancel() {
    if (!cancelTarget) return;
    try {
      if (cancelIsLastInvoice) {
        // A newer invoice may have been created while the dialog was open
        if (!(await isLastInvoiceOfYear(cancelTarget))) {
          setCancelIsLastInvoice(false);
          toast.error(t('inv.delete_not_last'));
          return;
        }
        await supabase.from('invoice_items').delete().eq('invoice_id', cancelTarget.id);
        await supabase.from('invoice_payment_schedules').delete().eq('invoice_id', cancelTarget.id);
        await supabase.from('payments').delete().eq('invoice_id', cancelTarget.id);
        const { error: deleteError } = await supabase.from('invoices').delete().eq('id', cancelTarget.id);
        // Never move the counter back if the invoice is still there
        if (deleteError) throw deleteError;
        await supabase
          .from('invoice_sequences')
          .update({ last_number: cancelTarget.invoice_sequence - 1 })
          .eq('year', cancelTarget.invoice_year);
        setInvoices((prev) => prev.filter((i) => i.id !== cancelTarget.id));
        toast.success(t('inv.deleted_permanently'));
      } else {
        await supabase
          .from('invoices')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .eq('id', cancelTarget.id);
        setInvoices((prev) =>
          prev.map((i) => (i.id === cancelTarget.id ? { ...i, status: 'cancelled' } : i))
        );
        toast.success(t('inv.cancelled'));
      }
      setCancelTarget(null);
    } catch {
      toast.error(t('error.save_failed'));
    }
  }

  // ---- reminder ----

  async function handleSendReminder() {
    if (!reminderTarget) return;
    try {
      const result = await sendReminder(reminderTarget.id, reminderLevelTarget, username || 'App');
      const { email_status: email, sms_status: sms } = result ?? {};
      if (email === 'sent' && sms === 'sent') {
        toast.success(t('rem.sent'));
      } else if (sms === 'sent' && email === 'failed') {
        toast(t('rem.sms_only'), { icon: '⚠️', duration: 8000 });
      } else if (email === 'sent' && sms === 'failed') {
        toast(t('rem.email_only'), { icon: '⚠️', duration: 8000 });
      } else if (email === 'failed' && sms === 'failed') {
        toast.error(t('rem.both_failed'), { duration: 8000 });
      } else {
        toast(t('rem.status_unknown'), { icon: '⚠️', duration: 8000 });
      }
      setReminderTarget(null);
      await fetchAllReminders();
    } catch (err) {
      toast.error('Napaka pri pošiljanju opomnika: ' + (err as Error).message);
    }
  }

  // ---- manual form ----

  async function initManualForm() {
    try {
      const settings = await getSettings();
      const today = todayLocalISO();
      const dueDate = calculateDueDate(today, settings?.payment_due_days ?? 30);
      setInvoiceNumReserved(false);
      setReservedInvoiceNum('');
      setReservedInvoiceSeq(0);
      setForm({
        ...BLANK_FORM,
        invoiceNumber: '',
        invoiceDate: today,
        dueDate,
        servicePeriod: getItalianMonth(new Date().getMonth(), new Date().getFullYear()),
        items: [],
      });
      setBillingMonth(Number(today.slice(5, 7)));
      setBillingYear(Number(today.slice(0, 4)));
      setFormStep(1);
      setPdfPreviewUrl(null);
      // Fetch invoice codes for autocomplete
      const { data: codes } = await supabase
        .from('invoice_codes')
        .select('*')
        .order('code', { ascending: true });
      setInvoiceCodes((codes as InvoiceCode[]) || []);
    } catch {
      toast.error(t('error.fetch_failed'));
    }
  }

  // Peek at next number (read-only, does NOT increment the sequence).
  // Re-runs when the invoice date moves to a different year.
  useEffect(() => {
    if (!showManualForm || editMode) return;
    setPeekedInvoiceNum('');
    if (formInvoiceYear === null) return;
    let stale = false;
    supabase
      .rpc('peek_next_invoice_number', { p_year: formInvoiceYear })
      .then(({ data }) => {
        if (!stale && data?.[0]) setPeekedInvoiceNum(data[0].invoice_number);
      });
    return () => { stale = true; };
  }, [showManualForm, editMode, formInvoiceYear]);

  async function getAndReserveInvoiceNumber(): Promise<{ number: string; sequence: number; year: number } | null> {
    if (formInvoiceYear === null) return null;
    if (hasReservedNum) {
      return { number: reservedInvoiceNum, sequence: reservedInvoiceSeq, year: formInvoiceYear };
    }
    const { data, error } = await supabase
      .rpc('get_next_invoice_number', { p_year: formInvoiceYear });
    if (error || !data?.[0]) return null;
    setReservedInvoiceNum(data[0].invoice_number);
    setReservedInvoiceSeq(data[0].sequence_number);
    setReservedInvoiceYear(formInvoiceYear);
    setInvoiceNumReserved(true);
    return { number: data[0].invoice_number, sequence: data[0].sequence_number, year: formInvoiceYear };
  }

  async function loadTemplateForType(
    invoiceType: InvoiceType,
    vehicle: Vehicle | undefined,
    client: Client | undefined,
    servicePeriod: string,
    invoiceDate: string
  ): Promise<FormItem[]> {
    const { data: template } = await supabase
      .from('invoice_templates')
      .select('*, lines:invoice_template_lines(*)')
      .eq('invoice_type', invoiceType)
      .single() as { data: InvoiceTemplate | null };

    if (!template?.lines || template.lines.length === 0) return [];

    template.lines.sort((a, b) => a.sort_order - b.sort_order);

    const vData = vehicle as unknown as Record<string, unknown> | undefined;
    const cData = client as unknown as Record<string, unknown> | undefined;

    return template.lines.map((line) => ({
      id: newItemId(),
      code: '',
      description: resolveVariables(line.content, {
        vehicle: vData ?? null,
        client: cData ?? null,
        servicePeriod,
        invoiceDate,
        contractDate: vehicle?.lease_start_date ?? undefined,
      }),
      quantity: line.quantity ?? 1,
      unit_price: resolveUnitPrice(line.unit_price_var, vData ?? null),
      line_type: line.line_type,
      show_translation: line.line_type !== 'space',
    }));
  }

  function cancelPendingVies() {
    if (viesTimerRef.current) clearTimeout(viesTimerRef.current);
    viesRequestRef.current += 1;
  }

  // Recomputes RC/VAT automatically from the client + VIES rule, always
  // clearing any manual override (rc_manual_off). `debounce` is used for the
  // live-typing VIES check triggered on client select; explicit user actions
  // (choosing "Reverse Charge (automatic)" in the VAT editor) run immediately.
  function recomputeAutoVat(client: Client, debounce: boolean) {
    cancelPendingVies();
    const requestId = viesRequestRef.current;
    if (client.country !== 'SI' && client.is_vat_payer && client.tax_number) {
      setForm((f) => ({
        ...f,
        viesStatus: 'checking',
        viesCode: '',
        rcManualOff: false,
        vatOverride: false,
        vatExceptionId: null,
        vatExceptionCustomText: null,
      }));
      const run = async () => {
        const result = await checkVies(client.tax_number!, client.country!);
        // Client changed, VAT chosen manually or form closed in the meantime
        if (requestId !== viesRequestRef.current) return;
        // No answer from VIES is not "invalid": leave VAT as is and let the user decide
        if (result.status === 'UNAVAILABLE' && isEuCountry(client.country)) {
          setForm((f) => ({ ...f, viesStatus: 'unavailable', viesCode: result.code }));
          return;
        }
        setForm((f) => ({
          ...f,
          viesStatus: result.valid ? 'valid' : 'invalid',
          isReverseCharge: shouldUseReverseCharge(client, result.valid),
        }));
      };
      if (debounce) {
        viesTimerRef.current = setTimeout(run, 500);
      } else {
        run();
      }
    } else {
      setForm((f) => ({
        ...f,
        viesStatus: 'not_applicable',
        isReverseCharge: false,
        rcManualOff: false,
        vatOverride: false,
        vatExceptionId: null,
        vatExceptionCustomText: null,
      }));
    }
  }

  function handleClientSelect(clientId: string) {
    const client = clients.find((c) => c.id === clientId);
    if (!client) return;
    const clientVehicles = vehicles.filter((v) => v.client_id === clientId);
    setFilteredVehicles(clientVehicles);
    setClientError(false);
    setForm((f) => ({ ...f, clientId, vehicleId: '', items: f.items.filter((i) => !i.isAutoVehicleLine), isReverseCharge: false, rcManualOff: false, vatOverride: false, vatExceptionId: null, vatExceptionCustomText: null, viesStatus: 'idle' }));
    setVatEditing(false);
    recomputeAutoVat(client, true);
  }

  function handleNextStep1() {
    if (!form.clientId) {
      toast.error(t('inv.client_required'));
      setClientError(true);
      return;
    }
    setClientError(false);
    if (vatUndecided) {
      toast.error(t('inv.vat_undecided_error'));
      return;
    }
    setFormStep(2);
  }

  async function handleVehicleSelect(vehicleId: string) {
    const vehicle = vehicles.find((v) => v.id === vehicleId);
    if (!vehicle) return;
    setForm((f) => ({ ...f, vehicleId }));
    const client = clients.find((c) => c.id === (vehicle.client_id ?? ''));
    const templateItems = await loadTemplateForType(
      form.invoiceType, vehicle, client, form.servicePeriod, form.invoiceDate
    );
    const items = form.invoiceType === 'monthly_rent'
      ? templateItems
      : [...buildVehicleLines(vehicle), ...templateItems];
    setForm((f) => ({ ...f, vehicleId, items }));
  }

  async function handleTypeChange(type: InvoiceType) {
    setForm((f) => ({ ...f, invoiceType: type }));
    const vehicle = vehicles.find((v) => v.id === form.vehicleId);
    const client = clients.find((c) => c.id === (vehicle?.client_id ?? ''));
    const templateItems = await loadTemplateForType(
      type, vehicle, client, form.servicePeriod, form.invoiceDate
    );
    const items = vehicle && type !== 'monthly_rent'
      ? [...buildVehicleLines(vehicle), ...templateItems]
      : templateItems;
    setForm((f) => ({ ...f, invoiceType: type, items }));
  }

  // live totals
  const formItems = form.items.map((i) => ({
    ...i, id: i.id, invoice_id: '', sort_order: 0, code: i.code || null, total: i.quantity * i.unit_price,
    line_type: i.line_type, show_translation: i.show_translation,
  } as InvoiceItem));

  const getFormSettings = async (): Promise<Settings> => getSettings();

  // A manual 0% override zeroes VAT just like reverse charge does.
  const formTotals = calculateInvoiceTotals(formItems, 22, form.isReverseCharge || form.vatOverride);

  // VAT-related columns to persist, accounting for a manual 0% override.
  function vatDbFields(settings: Settings | null) {
    const exceptionFull = form.vatOverride
      ? (form.vatExceptionId === VAT_EXCEPTION_CUSTOM_ID
          ? (form.vatExceptionCustomText?.trim() || null)
          : form.vatExceptionId === VAT_EXCEPTION_NONE_ID
            ? null
            : (VAT_EXCEPTION_TEXTS.find((e) => e.id === form.vatExceptionId)?.full ?? null))
      : null;
    return {
      subtotal: formTotals.subtotal,
      vat_rate: form.vatOverride ? 0 : (settings?.vat_rate ?? 22),
      vat_amount: formTotals.vatAmount,
      total: formTotals.total,
      is_reverse_charge: form.isReverseCharge,
      rc_manual_off: form.rcManualOff,
      vat_override: form.vatOverride,
      vat_exception_text: exceptionFull,
    };
  }

  async function goToStep3() {
    if (vatUndecided) {
      toast.error(t('inv.vat_undecided_error'));
      return;
    }
    setFormStep(3);
    if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    setPdfPreviewUrl(null);
    setFormPdfLoading(true);
    try {
      const settings = await getFormSettings();
      const client = clients.find((c) => c.id === form.clientId) || null;
      const vehicle = vehicles.find((v) => v.id === form.vehicleId) || null;
      const fakeInvoice: InvoiceRecord = {
        id: 'preview',
        invoice_number: form.invoiceNumber || (hasReservedNum ? reservedInvoiceNum : peekedInvoiceNum) || 'BOZZA',
        invoice_year: formInvoiceYear ?? currentYear,
        invoice_sequence: 0,
        invoice_type: form.invoiceType,
        client_id: form.clientId || null,
        vehicle_id: form.vehicleId || null,
        invoice_date: form.invoiceDate,
        service_date: null,
        service_period: form.servicePeriod,
        due_date: form.dueDate,
        contract_ref_date: null,
        contract_ref_it: null,
        contract_ref_sl: null,
        ...vatDbFields(settings),
        vat_exempt_reason: null,
        status: 'draft',
        sent_at: null,
        sent_to_email: null,
        pdf_url: null,
        pdf_path: null,
        language: client?.country === 'SI' ? 'sl' : 'it',
        notes: form.notes,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        billing_month: null,
        billing_year_check: null,
        input_language: null,
        client: client as Client,
        vehicle: vehicle as Vehicle,
        items: formItems,
        payment_schedules: form.usePaymentSchedule
          ? form.paymentSchedules.map((s) => ({
              id: s.id, invoice_id: 'preview', due_date: s.due_date,
              amount: s.amount, is_paid: false, paid_at: null, notes: null,
            }))
          : [],
      };
      const blob = await generateInvoicePDF(fakeInvoice, settings, invoiceCodes.length > 0 ? invoiceCodes : undefined);
      const url = URL.createObjectURL(blob);
      if (openPdfPreview(url)) {
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        return;
      }
    } catch {
      toast.error(t('error.pdf_failed'));
    } finally {
      setFormPdfLoading(false);
    }
  }

  async function handleSaveDraft() {
    setSavingDraft(true);
    try {
      const settings = await getFormSettings();
      const numData = await getAndReserveInvoiceNumber();
      if (!numData) {
        toast.error(t('error.invoice_number_failed'));
        return;
      }
      const invoiceRecord = {
        invoice_number: numData.number,
        invoice_year: numData.year,
        invoice_sequence: numData.sequence,
        invoice_type: form.invoiceType,
        client_id: form.clientId || null,
        vehicle_id: form.vehicleId || null,
        invoice_date: form.invoiceDate,
        service_period: form.servicePeriod,
        due_date: form.dueDate,
        contract_ref_it: null,
        contract_ref_sl: null,
        ...vatDbFields(settings),
        status: 'draft',
        language: (() => {
          const cc = clients.find((c) => c.id === form.clientId)?.country?.toUpperCase();
          if (cc === 'SI') return 'sl';
          if (cc === 'IT') return 'it';
          return 'en';
        })(),
        input_language: form.inputLanguage,
        notes: form.notes,
        billing_month: billingMonth,
        billing_year_check: billingYear,
      };

      const { data: newInv, error } = await supabase
        .from('invoices')
        .insert(invoiceRecord)
        .select()
        .single();

      if (error) throw error;

      await supabase.from('invoice_items').insert(
        form.items.map((item, i) => ({
          invoice_id: newInv.id,
          sort_order: i,
          code: item.code || null,
          description: item.description,
          line_type: item.line_type,
          quantity: item.quantity,
          unit_price: item.unit_price,
          show_translation: item.show_translation,
        }))
      );

      if (form.usePaymentSchedule && form.paymentSchedules.length > 0) {
        await supabase.from('invoice_payment_schedules').insert(
          form.paymentSchedules.map((s) => ({
            invoice_id: newInv.id,
            due_date: s.due_date,
            amount: s.amount,
            is_paid: false,
          }))
        );
      }

      closeManualForm();
      await fetchInvoices();
      toast.success(t('inv.save_draft'));
    } catch {
      toast.error(t('error.save_failed'));
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleSaveConfirmed() {
    setSavingDraft(true);
    try {
      const settings = await getFormSettings();
      const numData = await getAndReserveInvoiceNumber();
      if (!numData) {
        toast.error(t('error.invoice_number_failed'));
        return;
      }
      const invoiceRecord = {
        invoice_number: numData.number,
        invoice_year: numData.year,
        invoice_sequence: numData.sequence,
        invoice_type: form.invoiceType,
        client_id: form.clientId || null,
        vehicle_id: form.vehicleId || null,
        invoice_date: form.invoiceDate,
        service_period: form.servicePeriod,
        due_date: form.dueDate,
        contract_ref_it: null,
        contract_ref_sl: null,
        ...vatDbFields(settings),
        status: 'confirmed',
        language: (() => {
          const cc = clients.find((c) => c.id === form.clientId)?.country?.toUpperCase();
          if (cc === 'SI') return 'sl';
          if (cc === 'IT') return 'it';
          return 'en';
        })(),
        input_language: form.inputLanguage,
        notes: form.notes,
        billing_month: billingMonth,
        billing_year_check: billingYear,
      };

      const { data: newInv, error } = await supabase
        .from('invoices')
        .insert(invoiceRecord)
        .select()
        .single();
      if (error) throw error;

      await supabase.from('invoice_items').insert(
        form.items.map((item, i) => ({
          invoice_id: newInv.id,
          sort_order: i,
          code: item.code || null,
          description: item.description,
          line_type: item.line_type,
          quantity: item.quantity,
          unit_price: item.unit_price,
          show_translation: item.show_translation,
        }))
      );

      if (form.usePaymentSchedule && form.paymentSchedules.length > 0) {
        await supabase.from('invoice_payment_schedules').insert(
          form.paymentSchedules.map((s) => ({
            invoice_id: newInv.id,
            due_date: s.due_date,
            amount: s.amount,
            is_paid: false,
          }))
        );
      }

      closeManualForm();
      await fetchInvoices();
      toast.success('Račun potrjen / Fattura confermata');
    } catch {
      toast.error(t('error.save_failed'));
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleSaveAndSend() {
    setSavingDraft(true);
    try {
      const settings = await getFormSettings();
      const numData = await getAndReserveInvoiceNumber();
      if (!numData) {
        toast.error(t('error.invoice_number_failed'));
        return;
      }
      const invoiceRecord = {
        invoice_number: numData.number,
        invoice_year: numData.year,
        invoice_sequence: numData.sequence,
        invoice_type: form.invoiceType,
        client_id: form.clientId || null,
        vehicle_id: form.vehicleId || null,
        invoice_date: form.invoiceDate,
        service_period: form.servicePeriod,
        due_date: form.dueDate,
        contract_ref_it: null,
        contract_ref_sl: null,
        ...vatDbFields(settings),
        status: 'confirmed',
        language: (() => {
          const cc = clients.find((c) => c.id === form.clientId)?.country?.toUpperCase();
          if (cc === 'SI') return 'sl';
          if (cc === 'IT') return 'it';
          return 'en';
        })(),
        input_language: form.inputLanguage,
        notes: form.notes,
        billing_month: billingMonth,
        billing_year_check: billingYear,
      };

      const { data: newInv, error } = await supabase
        .from('invoices')
        .insert(invoiceRecord)
        .select()
        .single();
      if (error) throw error;

      await supabase.from('invoice_items').insert(
        form.items.map((item, i) => ({
          invoice_id: newInv.id,
          sort_order: i,
          code: item.code || null,
          description: item.description,
          line_type: item.line_type,
          quantity: item.quantity,
          unit_price: item.unit_price,
          show_translation: item.show_translation,
        }))
      );

      if (form.usePaymentSchedule && form.paymentSchedules.length > 0) {
        await supabase.from('invoice_payment_schedules').insert(
          form.paymentSchedules.map((s) => ({
            invoice_id: newInv.id,
            due_date: s.due_date,
            amount: s.amount,
            is_paid: false,
          }))
        );
      }

      await sendInvoiceById(newInv.id);
      closeManualForm();
      await fetchInvoices();
      toast.success(`${t('inv.send')} ✓`);
    } catch {
      toast.error(t('error.save_failed'));
    } finally {
      setSavingDraft(false);
    }
  }

  function closeManualForm() {
    cancelPendingVies();
    if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    setPdfPreviewUrl(null);
    setShowManualForm(false);
    setShowLeaveConfirm(false);
    setForm(BLANK_FORM);
    setVatEditing(false);
    setVatDraftMode('full');
    setVatDraftExceptionId(null);
    setBillingMonth(new Date().getMonth() + 1);
    setBillingYear(new Date().getFullYear());
    setFormStep(1);
    setEditMode(false);
    setEditingInvoice(null);
    setPeekedInvoiceNum('');
    setInvoiceNumReserved(false);
    setReservedInvoiceNum('');
    setReservedInvoiceSeq(0);
  }

  function isFormDirty(): boolean {
    return form.clientId !== '' || form.items.some((item) => item.unit_price > 0);
  }

  function handleAttemptClose() {
    if (isFormDirty()) {
      setShowLeaveConfirm(true);
    } else {
      closeManualForm();
    }
  }

  async function handleOpenEdit(invoice: InvoiceRecord) {
    try {
      const full = await fetchFullInvoice(invoice.id);
      const clientVehicles = vehicles.filter((v) => v.client_id === full.client_id);
      setFilteredVehicles(clientVehicles);
      setEditMode(true);
      setEditingInvoice(full);
      setForm({
        invoiceNumber: full.invoice_number,
        invoiceDate: full.invoice_date,
        invoiceType: full.invoice_type,
        servicePeriod: full.service_period || '',
        clientId: full.client_id || '',
        vehicleId: full.vehicle_id || '',
        isReverseCharge: full.is_reverse_charge,
        rcManualOff: full.rc_manual_off ?? false,
        vatOverride: full.vat_override ?? false,
        vatExceptionId: full.vat_override
          ? (findVatExceptionByFull(full.vat_exception_text)?.id
              ?? (full.vat_exception_text ? VAT_EXCEPTION_CUSTOM_ID : VAT_EXCEPTION_NONE_ID))
          : null,
        vatExceptionCustomText: full.vat_override && !findVatExceptionByFull(full.vat_exception_text)
          ? (full.vat_exception_text || null)
          : null,
        viesStatus: 'idle',
        viesCode: '',
        dueDate: full.due_date || '',
        notes: full.notes || '',
        items: (full.items || []).map((item) => ({
          id: item.id,
          code: item.code || '',
          description: item.description,
          quantity: item.quantity,
          unit_price: item.unit_price,
          line_type: item.line_type,
          show_translation: item.show_translation ?? true,
        })),
        usePaymentSchedule: (full.payment_schedules || []).length > 0,
        paymentSchedules: (full.payment_schedules || []).map((s) => ({
          id: s.id,
          due_date: s.due_date,
          amount: s.amount,
        })),
        inputLanguage: (full as InvoiceRecord & { input_language?: 'IT' | 'SL' }).input_language || 'IT',
      });
      setBillingMonth(full.billing_month || Number(full.invoice_date.slice(5, 7)));
      setBillingYear(full.billing_year_check || Number(full.invoice_date.slice(0, 4)));
      setFormStep(2);
      setPdfPreviewUrl(null);
      setShowManualForm(true);
      // Fetch invoice codes for autocomplete
      const { data: codes } = await supabase
        .from('invoice_codes')
        .select('*')
        .order('code', { ascending: true });
      setInvoiceCodes((codes as InvoiceCode[]) || []);
    } catch {
      toast.error(t('error.fetch_failed'));
    }
  }

  async function handleSaveEdit() {
    if (!editingInvoice) return;
    setSavingDraft(true);
    try {
      const settings = await getFormSettings();

      const { error: updateError } = await supabase.from('invoices').update({
        invoice_type:     form.invoiceType,
        client_id:        form.clientId || null,
        vehicle_id:       form.vehicleId || null,
        invoice_date:     form.invoiceDate,
        service_period:   form.servicePeriod,
        due_date:         form.dueDate,
        contract_ref_it:  null,
        contract_ref_sl:  null,
        ...vatDbFields(settings),
        language:         clients.find((c) => c.id === form.clientId)?.country === 'SI' ? 'sl' : 'it',
        input_language:   form.inputLanguage,
        notes:            form.notes,
        billing_month:    billingMonth,
        billing_year_check: billingYear,
        updated_at:       new Date().toISOString(),
      }).eq('id', editingInvoice.id);
      if (updateError) throw updateError;

      await supabase.from('invoice_items').delete().eq('invoice_id', editingInvoice.id);
      await supabase.from('invoice_items').insert(
        form.items.map((item, i) => ({
          invoice_id: editingInvoice.id,
          sort_order: i,
          code: item.code || null,
          description: item.description,
          line_type: item.line_type,
          quantity: item.quantity,
          unit_price: item.unit_price,
          show_translation: item.show_translation,
        }))
      );

      await supabase.from('invoice_payment_schedules').delete().eq('invoice_id', editingInvoice.id);
      if (form.usePaymentSchedule && form.paymentSchedules.length > 0) {
        await supabase.from('invoice_payment_schedules').insert(
          form.paymentSchedules.map((s) => ({
            invoice_id: editingInvoice.id,
            due_date: s.due_date,
            amount: s.amount,
            is_paid: false,
          }))
        );
      }

      // Regenerate and re-upload PDF
      const client = clients.find((c) => c.id === form.clientId) || null;
      const vehicle = vehicles.find((v) => v.id === form.vehicleId) || null;
      const fullInvoiceForPdf: InvoiceRecord = {
        ...editingInvoice,
        invoice_type: form.invoiceType,
        invoice_date: form.invoiceDate,
        service_period: form.servicePeriod,
        due_date: form.dueDate,
        contract_ref_it: null,
        contract_ref_sl: null,
        ...vatDbFields(settings),
        client: client as Client,
        vehicle: vehicle as Vehicle,
        items: formItems,
        payment_schedules: form.usePaymentSchedule
          ? form.paymentSchedules.map((s) => ({
              id: s.id, invoice_id: editingInvoice.id,
              due_date: s.due_date, amount: s.amount,
              is_paid: false, paid_at: null, notes: null,
            }))
          : [],
      };
      const pdfBlob = await generateInvoicePDF(fullInvoiceForPdf, settings, invoiceCodes.length > 0 ? invoiceCodes : undefined);
      const pdfPath = `invoices/${editingInvoice.invoice_year}/${editingInvoice.invoice_number.replace('/', '-')}.pdf`;
      await supabase.storage.from('invoice-pdfs').upload(pdfPath, pdfBlob, { contentType: 'application/pdf', upsert: true });
      await supabase.from('invoices').update({ pdf_path: pdfPath }).eq('id', editingInvoice.id);

      closeManualForm();
      await fetchInvoices();
      toast.success(t('inv.updated'));
    } catch {
      toast.error(t('error.save_failed'));
    } finally {
      setSavingDraft(false);
    }
  }

  const years = [currentYear - 2, currentYear - 1, currentYear, currentYear + 1];

  const billingMonths = [
    { value: 1,  it: 'Gennaio',   sl: 'Januar' },
    { value: 2,  it: 'Febbraio',  sl: 'Februar' },
    { value: 3,  it: 'Marzo',     sl: 'Marec' },
    { value: 4,  it: 'Aprile',    sl: 'April' },
    { value: 5,  it: 'Maggio',    sl: 'Maj' },
    { value: 6,  it: 'Giugno',    sl: 'Junij' },
    { value: 7,  it: 'Luglio',    sl: 'Julij' },
    { value: 8,  it: 'Agosto',    sl: 'Avgust' },
    { value: 9,  it: 'Settembre', sl: 'September' },
    { value: 10, it: 'Ottobre',   sl: 'Oktober' },
    { value: 11, it: 'Novembre',  sl: 'November' },
    { value: 12, it: 'Dicembre',  sl: 'December' },
  ];

  // Keep the stored year selectable when editing an invoice outside the default range
  const billingYears = years.includes(billingYear) ? years : [...years, billingYear].sort((a, b) => a - b);

  const genDefaultDueDate = useMemo(() => {
    const d = new Date(invoiceDate);
    d.setDate(d.getDate() + genDueDays);
    return d.toISOString().split('T')[0];
  }, [invoiceDate, genDueDays]);

  // New invoice: billing period follows the invoice date. When editing, the
  // stored billing period is kept (it may differ, e.g. January billed on 31 Dec).
  function handleInvoiceDateChange(value: string) {
    setForm((f) => ({ ...f, invoiceDate: value }));
    const year = getInvoiceYear(value);
    if (editMode || year === null) return;
    setBillingMonth(Number(value.slice(5, 7)));
    setBillingYear(year);
  }

  // ---- render ----

  return (
    <div className="space-y-5 animate-fadeIn">
      {/* ---- Title + action buttons (desktop: side by side, mobile: stacked) ---- */}
      <div className="flex items-center justify-between gap-3">
        <h2 className="page-title">{t('inv.title')}</h2>
        <div className="hidden sm:flex items-center gap-2 flex-shrink-0">
          <button
            onClick={handleGenerateMonthlyClick}
            disabled={generating}
            className="btn-secondary text-sm flex items-center gap-1.5"
          >
            {generating ? <span className="spinner w-3.5 h-3.5" /> : <FileText size={15} />}
            {generating ? t('inv.generating') : t('inv.generate_monthly')}
          </button>
          <button
            onClick={() => { setShowManualForm(true); initManualForm(); }}
            className="btn-primary text-sm flex items-center gap-1.5"
          >
            <Plus size={15} />
            {t('inv.new_manual')}
          </button>
        </div>
      </div>

      {/* Mobile: buttons below title */}
      <div className="flex sm:hidden gap-2">
        <button
          onClick={handleGenerateMonthlyClick}
          disabled={generating}
          className="btn-secondary text-sm flex items-center gap-1.5 flex-1 justify-center"
        >
          {generating ? <span className="spinner w-3.5 h-3.5" /> : <FileText size={15} />}
          {generating ? t('inv.generating') : t('inv.generate_monthly')}
        </button>
        <button
          onClick={() => { setShowManualForm(true); initManualForm(); }}
          className="btn-primary text-sm flex items-center gap-1.5 flex-1 justify-center"
        >
          <Plus size={15} />
          {t('inv.new_manual')}
        </button>
      </div>

      {/* ---- Collapsible filters ---- */}
      <div>
        <button
          onClick={() => setFiltersOpen((o) => !o)}
          className="flex items-center gap-1.5 text-sm font-medium text-text-muted hover:text-text-dark transition-colors px-3 py-1.5 rounded-lg border border-accent-muted bg-white hover:bg-accent-soft"
        >
          <Filter size={14} />
          Filtri
          {filtersOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {(filterMonth !== '' || filterStatus !== 'all' || searchQuery) && (
            <span className="ml-1 w-2 h-2 rounded-full bg-primary inline-block" />
          )}
        </button>
        {filtersOpen && (
          <div className="mt-2 flex flex-wrap gap-2 items-center">
            <SelectFilter
              value={filterYear}
              onChange={(e) => setFilterYear(Number(e.target.value))}
            >
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </SelectFilter>
            <SelectFilter
              value={filterMonth}
              onChange={(e) => setFilterMonth(e.target.value === '' ? '' : Number(e.target.value))}
            >
              <option value="">— mesec —</option>
              {MONTHS.map((m, i) => <option key={i + 1} value={i + 1}>{m}</option>)}
            </SelectFilter>
            <SelectFilter
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value as InvoiceStatus | 'all')}
            >
              <option value="all">— status —</option>
              {INVOICE_STATUSES.map((s) => (
                <option key={s} value={s}>{t(`inv.status_${s}`)}</option>
              ))}
            </SelectFilter>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('common.search')}
              className="appearance-none bg-white border border-accent-muted rounded-lg pl-3 pr-3 py-1.5 text-sm text-text-dark focus:outline-none focus:border-primary transition-colors placeholder-text-muted"
              style={{ minWidth: 160 }}
            />
            {(filterMonth !== '' || filterStatus !== 'all' || searchQuery) && (
              <button
                onClick={() => { setFilterMonth(''); setFilterStatus('all'); setSearchQuery(''); }}
                className="text-xs text-text-muted hover:text-danger transition-colors flex items-center gap-1"
              >
                <X size={12} />
                Počisti
              </button>
            )}
          </div>
        )}
      </div>

      {/* ---- Type filter pills ---- */}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setFilterType('all')}
          className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${filterType === 'all' ? 'bg-primary text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
        >
          {t('inv.filter_all')}
        </button>
        {INVOICE_TYPES.map((type) => (
          <button
            key={type}
            onClick={() => setFilterType(type)}
            className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${filterType === type ? 'bg-primary text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
          >
            {t(`inv.type_${type}`)}
          </button>
        ))}
      </div>

      {/* ---- KPI Cards ---- */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="card p-4">
          <p className="text-xs text-text-muted font-medium uppercase tracking-wider mb-1">{t('inv.kpi_monthly_total')}</p>
          {loading ? (
            <div className="h-8 w-24 bg-gray-100 rounded animate-pulse" />
          ) : (
            <p className="text-2xl font-bold text-text-dark">€ {formatCurrency(kpiTotal)}</p>
          )}
        </div>
        <div className="card p-4">
          <p className="text-xs text-text-muted font-medium uppercase tracking-wider mb-1">{t('inv.kpi_outstanding')}</p>
          {loading ? (
            <div className="h-8 w-24 bg-gray-100 rounded animate-pulse" />
          ) : (
            <p className="text-2xl font-bold text-amber-600">€ {formatCurrency(kpiPending)}</p>
          )}
        </div>
        <div className="card p-4">
          <p className="text-xs text-text-muted font-medium uppercase tracking-wider mb-1">{t('inv.kpi_collected').replace('{year}', String(currentYear))}</p>
          {loading ? (
            <div className="h-8 w-24 bg-gray-100 rounded animate-pulse" />
          ) : (
            <p className="text-2xl font-bold text-accent">€ {formatCurrency(kpiPaid)}</p>
          )}
        </div>
      </div>

      {/* ---- Table ---- */}
      <div className="card overflow-hidden">
        {loading ? (
          <div className="p-8 space-y-3">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="h-10 bg-gray-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-text-muted gap-3">
            <FileText size={40} strokeWidth={1.2} />
            <p className="text-sm">{t('inv.no_invoices')}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="table-header">{t('inv.number')}</th>
                  <th className="table-header">{t('inv.date')}</th>
                  <th className="table-header">{t('inv.client')}</th>
                  <th className="table-header">{t('inv.vehicle')}</th>
                  <th className="table-header">{t('inv.type')}</th>
                  <th className="table-header text-right">{t('inv.subtotal')}</th>
                  <th className="table-header text-right">{t('inv.vat')}</th>
                  <th className="table-header text-right">{t('inv.total')}</th>
                  <th className="table-header">{t('inv.status')}</th>
                  <th className="table-header">{t('rem.reminders')}</th>
                  <th className="table-header">Azioni</th>
                </tr>
              </thead>
              <tbody>
                {paginatedInvoices.map((inv) => (
                  <tr
                    key={inv.id}
                    className={`table-row ${inv.status === 'cancelled' ? 'opacity-50' : ''}`}
                  >
                    <td className="table-cell">
                      <span className={`font-mono font-bold text-primary ${inv.status === 'cancelled' ? 'line-through' : ''}`}>
                        {inv.invoice_number}
                      </span>
                    </td>
                    <td className="table-cell text-sm text-text-muted">{formatDate(inv.invoice_date)}</td>
                    <td className="table-cell text-sm">
                      {inv.client ? clientDisplayName(inv.client as Client) : '—'}
                    </td>
                    <td className="table-cell">
                      {inv.vehicle ? (
                        <span className="font-mono text-xs">{inv.vehicle.registration_number}</span>
                      ) : '—'}
                    </td>
                    <td className="table-cell">
                      <TypeBadge type={inv.invoice_type} t={t} />
                    </td>
                    <td className="table-cell text-right text-sm">€ {formatCurrency(inv.subtotal)}</td>
                    <td className="table-cell text-right text-sm">
                      {inv.is_reverse_charge ? (
                        <span className="px-1.5 py-0.5 rounded text-xs bg-amber-100 text-amber-700 font-medium">RC</span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded text-xs bg-green-100 text-green-700 font-medium">{inv.vat_rate}%</span>
                      )}
                    </td>
                    <td className="table-cell text-right font-semibold text-sm">€ {formatCurrency(inv.total)}</td>
                    <td className="table-cell">
                      <StatusBadge status={inv.status} t={t} />
                    </td>
                    <td className="table-cell">
                      {inv.status === 'sent' && (() => {
                        const rems = remindersByInvoice.get(inv.id) ?? [];
                        const nextLevel = rems.length === 0
                          ? 1
                          : Math.min(Math.max(...rems.map((r) => r.reminder_level)) + 1, 5);
                        const isDisabled = nextLevel > 4;
                        return (
                          <div className="flex items-center gap-1">
                            <button
                              disabled={isDisabled}
                              onClick={() => {
                                setReminderTarget(inv);
                                setReminderLevelTarget(nextLevel);
                              }}
                              title={isDisabled ? t('rem.all_sent') : (REMINDER_LEVEL_NAMES[nextLevel] ?? '')}
                              className={`flex items-center gap-1 p-1.5 rounded text-xs font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${isDisabled ? 'bg-gray-100 text-gray-400' : (REMINDER_BUTTON_COLORS[nextLevel] ?? 'bg-primary text-white hover:bg-primary-hover')}`}
                            >
                              <Bell size={12} strokeWidth={2} />
                              {!isDisabled && <span>{nextLevel}</span>}
                            </button>
                            {rems.length > 0 && (
                              <ReminderHistoryPopover reminders={rems}>
                                <span className="w-5 h-5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold flex items-center justify-center cursor-pointer hover:bg-amber-200 transition-colors">
                                  {rems.length}
                                </span>
                              </ReminderHistoryPopover>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="table-cell">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => openPreview(inv)}
                          className="p-1.5 rounded hover:bg-accent-soft text-text-muted hover:text-primary transition-colors"
                          title={t('inv.preview')}
                        >
                          <Eye size={15} strokeWidth={1.8} />
                        </button>
                        <button
                          onClick={() => handleOpenEdit(inv)}
                          className="p-1.5 rounded hover:bg-accent-soft text-text-muted hover:text-primary transition-colors"
                          title="Uredi / Modifica"
                        >
                          <Pencil size={15} strokeWidth={1.8} />
                        </button>
                        {(inv.status === 'draft' || inv.status === 'confirmed') && (
                          <button
                            onClick={() => setSendTarget(inv)}
                            className="p-1.5 rounded hover:bg-accent-soft text-text-muted hover:text-primary transition-colors"
                            title={t('inv.send')}
                          >
                            <Send size={15} strokeWidth={1.8} />
                          </button>
                        )}
                        <button
                          onClick={() => handleDownload(inv)}
                          className="p-1.5 rounded hover:bg-accent-soft text-text-muted hover:text-primary transition-colors"
                          title={t('inv.download')}
                        >
                          <Download size={15} strokeWidth={1.8} />
                        </button>
                        {inv.status === 'sent' && (
                          <button
                            onClick={() => setMarkPaidTarget(inv)}
                            className="p-1.5 rounded hover:bg-accent-soft text-text-muted hover:text-accent transition-colors"
                            title={t('inv.mark_paid')}
                          >
                            <CheckCircle size={15} strokeWidth={1.8} />
                          </button>
                        )}
                        {(inv.status === 'draft' || inv.status === 'confirmed') && (
                          <button
                            onClick={() => openCancelModal(inv)}
                            className="p-1.5 rounded hover:bg-red-50 text-text-muted hover:text-danger transition-colors"
                            title={t('inv.cancel')}
                          >
                            <X size={15} strokeWidth={1.8} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ---- Pagination ---- */}
      {!loading && totalPages > 1 && (
        <div className="flex items-center justify-between gap-4 pt-2">
          <span className="text-xs text-text-muted">
            {t('pagination.showing')
              .replace('{from}', String((currentPage - 1) * PAGE_SIZE + 1))
              .replace('{to}', String(Math.min(currentPage * PAGE_SIZE, filtered.length)))
              .replace('{total}', String(filtered.length))}
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setCurrentPage((p) => p - 1)}
              disabled={currentPage === 1}
              className="flex items-center gap-1 px-2 py-1.5 text-sm rounded hover:bg-accent-soft disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft size={15} strokeWidth={1.8} />
              {t('pagination.previous')}
            </button>

            {(() => {
              const pages: (number | 'gap')[] = [];
              for (let i = 1; i <= totalPages; i++) {
                if (i === 1 || i === totalPages || Math.abs(i - currentPage) <= 2) {
                  pages.push(i);
                } else if (pages[pages.length - 1] !== 'gap') {
                  pages.push('gap');
                }
              }
              return pages.map((p, idx) =>
                p === 'gap' ? (
                  <span key={`gap-${idx}`} className="px-1 text-text-muted text-sm">…</span>
                ) : (
                  <button
                    key={p}
                    onClick={() => setCurrentPage(p)}
                    className={`min-w-[2rem] h-8 px-2 rounded text-sm font-medium transition-colors border ${
                      p === currentPage
                        ? 'bg-primary text-white border-primary'
                        : 'bg-white border-accent-muted hover:bg-accent-soft'
                    }`}
                  >
                    {p}
                  </button>
                )
              );
            })()}

            <button
              onClick={() => setCurrentPage((p) => p + 1)}
              disabled={currentPage === totalPages}
              className="flex items-center gap-1 px-2 py-1.5 text-sm rounded hover:bg-accent-soft disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              {t('pagination.next')}
              <ChevronRight size={15} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      )}

      {/* ===== MODALS ===== */}

      {/* ---- Generate confirm modal ---- */}
      {showGenerateConfirm && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setShowGenerateConfirm(false)}>
          <div className="bg-white rounded-10 shadow-xl p-6 max-w-sm w-full animate-slideIn" onClick={(e) => e.stopPropagation()}>
            <h3 className="section-title mb-2">
              {t('inv.generate_monthly')}
            </h3>
            <div className="flex gap-3 mb-4">
              <div className="relative flex-1">
                <select
                  value={genMonth}
                  onChange={(e) => setGenMonth(Number(e.target.value))}
                  className="appearance-none input-field pr-8 cursor-pointer"
                >
                  {MONTHS.map((m, i) => <option key={i + 1} value={i + 1}>{m}</option>)}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-text-muted" size={14} />
              </div>
              <div className="relative flex-1">
                <select
                  value={genYear}
                  onChange={(e) => setGenYear(Number(e.target.value))}
                  className="appearance-none input-field pr-8 cursor-pointer"
                >
                  {years.map((y) => <option key={y} value={y}>{y}</option>)}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-text-muted" size={14} />
              </div>
            </div>
            <div className="mb-4">
              <label className="block text-xs font-medium text-text-muted mb-1">
                {t('inv.invoice_date_field')}
              </label>
              <input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                className="input-field w-full"
              />
              <p className="text-xs text-text-muted mt-1">{t('inv.invoice_date_note')}</p>
            </div>
            <div className="mb-4">
              <label className="block text-xs font-medium text-text-muted mb-2">
                {language === 'sl' ? 'Rok plačila' : 'Scadenza'}
              </label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="genDueDateMode"
                    value="default"
                    checked={genDueDateMode === 'default'}
                    onChange={() => setGenDueDateMode('default')}
                    className="accent-primary"
                  />
                  <span className="text-sm text-text-muted">
                    {t('inv.due_date_default')} ({genDueDays} {language === 'sl' ? 'dni' : 'giorni'})
                    {genDefaultDueDate && (
                      <span className="ml-1 font-medium text-text-dark">
                        → {new Date(genDefaultDueDate).toLocaleDateString(language === 'sl' ? 'sl-SI' : 'it-IT')}
                      </span>
                    )}
                  </span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="genDueDateMode"
                    value="custom"
                    checked={genDueDateMode === 'custom'}
                    onChange={() => setGenDueDateMode('custom')}
                    className="accent-primary"
                  />
                  <span className="text-sm text-text-muted shrink-0">{t('inv.due_date_custom')}:</span>
                  {genDueDateMode === 'custom' && (
                    <input
                      type="date"
                      value={genCustomDueDate || genDefaultDueDate}
                      onChange={(e) => setGenCustomDueDate(e.target.value)}
                      className="input-field flex-1 text-sm"
                    />
                  )}
                </label>
              </div>
            </div>
            <p className="text-sm text-text-muted mb-1">
              {t('inv.generate_confirm_title').replace('?', '')} — <strong>{MONTHS[genMonth - 1]} {genYear}</strong>
            </p>
            <p className="text-xs text-text-muted mb-4">
              {t('inv.generate_confirm_body')}
            </p>
            {generating && (
              <p className="text-xs text-text-muted mb-3">
                To lahko traja do 30 sekund / Potrebbe richiedere fino a 30 secondi
              </p>
            )}
            <div className="flex justify-end gap-3">
              <button onClick={() => setShowGenerateConfirm(false)} className="btn-secondary" disabled={generating}>
                {t('btn.cancel')}
              </button>
              <button onClick={handleGenerateMonthly} disabled={generating} className="btn-primary flex items-center gap-2">
                {generating && <span className="spinner w-3.5 h-3.5" />}
                {generating ? t('inv.generating') : t('inv.generate_monthly')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Generate results modal ---- */}
      {generateResults && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setGenerateResults(null)}>
          <div className="bg-white rounded-10 shadow-xl p-6 max-w-sm w-full animate-slideIn" onClick={(e) => e.stopPropagation()}>
            <h3 className="section-title mb-4">
              {t('inv.generate_result_title')} — {generateResults.period}
            </h3>
            <div className="space-y-2 text-sm mb-2">
              <p>✅ {t('inv.generate_created')}: <strong>{generateResults.created}</strong></p>
              <p>⏭ {t('inv.generate_skipped')}: <strong>{generateResults.skipped}</strong></p>
              <p>❌ {t('inv.generate_errors')}: <strong>{generateResults.errors}</strong></p>
            </div>
            <p className="text-xs text-text-muted mb-1">{t('inv.draft_status_note')}</p>
            <p className="text-xs text-text-muted mb-5">
              Pojdi na stran Računi za pregled in pošiljanje. / Vai alla pagina Fatture per revisione e invio.
            </p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setGenerateResults(null)} className="btn-secondary">
                {t('common.close')}
              </button>
              <button
                onClick={() => {
                  setFilterStatus('draft');
                  setFilterMonth(genMonth);
                  setFilterYear(genYear);
                  setGenerateResults(null);
                }}
                className="btn-primary"
              >
                {t('inv.go_to_invoices')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Send confirm modal ---- */}
      {sendTarget && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => !sending && setSendTarget(null)}>
          <div className="bg-white rounded-10 shadow-xl p-6 max-w-sm w-full animate-slideIn" onClick={(e) => e.stopPropagation()}>
            <h3 className="section-title mb-3">{t('inv.send')}</h3>
            <p className="text-sm text-text-muted mb-1">
              {t('inv.confirm_send').replace('{email}', sendTarget.client?.email || '—')}
            </p>
            <p className="text-sm font-semibold text-text-dark mb-4">
              {sendTarget.invoice_number} — € {formatCurrency(sendTarget.total)}
            </p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setSendTarget(null)} disabled={sending} className="btn-secondary">
                {t('btn.cancel')}
              </button>
              <button onClick={handleSend} disabled={sending} className="btn-primary">
                {sending ? t('inv.sending') : t('inv.send')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Cancel / Delete confirm modal ---- */}
      {cancelTarget && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setCancelTarget(null)}>
          <div className="bg-white rounded-10 shadow-xl p-6 max-w-sm w-full animate-slideIn" onClick={(e) => e.stopPropagation()}>
            <h3 className="section-title mb-3">
              {cancelIsLastInvoice ? t('inv.delete_last_title') : t('inv.cancel_title')}
            </h3>
            <p className="text-sm text-text-muted mb-1">
              {cancelIsLastInvoice
                ? t('inv.delete_last_body').replace('{number}', cancelTarget.invoice_number)
                : t('inv.cancel_body').replace('{number}', cancelTarget.invoice_number)}
            </p>
            <p className="text-sm font-semibold text-text-dark mb-4">{cancelTarget.invoice_number}</p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setCancelTarget(null)} className="btn-secondary">{t('btn.cancel')}</button>
              <button onClick={handleCancel} className="btn-danger">
                {cancelIsLastInvoice ? t('inv.delete_last_title') : t('inv.cancel_title')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Mark As Paid Modal ---- */}
      {markPaidTarget && (
        <MarkAsPaidModal
          invoice={markPaidTarget}
          t={t}
          onClose={() => setMarkPaidTarget(null)}
          onConfirm={(data) => handleConfirmPayment(data, markPaidTarget)}
        />
      )}

      {/* ---- PDF Preview modal ---- */}
      {previewInvoice && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={closePreview}>
          <div
            className="bg-white rounded-10 shadow-2xl flex flex-col animate-slideIn"
            style={{ maxWidth: 800, width: '100%', height: '90vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3 border-b border-accent-soft">
              <div className="flex items-center gap-3">
                <span className="font-mono font-bold text-primary">{previewInvoice.invoice_number}</span>
                <StatusBadge status={previewInvoice.status} t={t} />
              </div>
              <button onClick={closePreview} className="p-1.5 rounded hover:bg-accent-soft text-text-muted">
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 min-h-0">
              {pdfLoading ? (
                <div className="h-full flex items-center justify-center">
                  <span className="spinner" />
                </div>
              ) : pdfPreviewUrl ? (
                <PdfPreviewContent pdfUrl={pdfPreviewUrl} t={t} />
              ) : (
                <div className="h-full flex items-center justify-center text-text-muted text-sm">
                  {t('error.pdf_failed')}
                </div>
              )}
            </div>
            {/* Payment history */}
            {previewPayments.length > 0 && (() => {
              const totalPaid = previewPayments.reduce((s, p) => s + p.amount, 0);
              const remaining = previewInvoice.total - totalPaid;
              return (
                <div className="border-t border-accent-soft px-5 py-3 bg-bg/50 max-h-40 overflow-y-auto">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-semibold text-text-muted uppercase tracking-wider">{t('pay.payment_history')}</p>
                    {remaining <= 0 ? (
                      <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-accent-soft text-primary">{t('pay.paid_in_full')}</span>
                    ) : (
                      <span className="text-xs text-amber-600 font-medium">{t('pay.partially_paid')} — {t('pay.remaining')}: € {formatCurrency(remaining)}</span>
                    )}
                  </div>
                  <div className="space-y-1">
                    {previewPayments.map((p) => (
                      <div key={p.id} className="flex items-center justify-between text-xs">
                        <span className="text-text-muted font-mono">{p.payment_date.split('-').reverse().join('/')}</span>
                        <span className="font-bold text-primary">€ {formatCurrency(p.amount)}</span>
                        <span className="text-text-muted">{p.method ?? '—'}</span>
                        {p.is_partial ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">{t('pay.partial')}</span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded-full bg-accent-soft text-primary">{t('pay.full')}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            <div className="flex items-center justify-between px-5 py-3 border-t border-accent-soft">
              <button
                onClick={() => { closePreview(); handleOpenEdit(previewInvoice); }}
                className="btn-secondary text-sm flex items-center gap-1.5"
                title="Uredi / Modifica"
              >
                <Pencil size={14} strokeWidth={1.8} />
                Uredi / Modifica
              </button>
              <div className="flex items-center gap-3">
                <button onClick={() => handleDownload(previewInvoice)} className="btn-secondary text-sm">
                  <Download size={14} className="inline mr-1" />
                  {t('inv.download')}
                </button>
                {previewInvoice.status === 'draft' && (
                  <button onClick={() => handleConfirm(previewInvoice)} className="btn-primary text-sm">
                    {t('inv.confirm')}
                  </button>
                )}
                {(previewInvoice.status === 'draft' || previewInvoice.status === 'confirmed') && (
                  <button onClick={() => { closePreview(); setSendTarget(previewInvoice); }} className="btn-primary text-sm">
                    {t('inv.send')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ---- Manual Invoice Form modal ---- */}
      {showManualForm && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={handleAttemptClose}>
          <div
            className="bg-white rounded-10 shadow-2xl flex flex-col animate-slideIn w-full overflow-hidden"
            style={{ maxWidth: 860, maxHeight: '95vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="flex items-center justify-between px-5 py-3 border-b border-accent-soft flex-shrink-0">
              <div className="flex items-center gap-4">
                <h3 className="section-title">
                  {editMode ? 'Uredi račun / Modifica fattura' : t('inv.new_manual')}
                </h3>
                <div className="flex gap-1">
                  {[1, 2, 3].map((s) => (
                    <div key={s} className={`w-6 h-1.5 rounded-full transition-colors ${formStep >= s ? 'bg-primary' : 'bg-gray-200'}`} />
                  ))}
                </div>
              </div>
              <button onClick={handleAttemptClose} className="p-1.5 rounded hover:bg-accent-soft text-text-muted">
                <X size={18} />
              </button>
            </div>

            {/* Modal body */}
            <div className="flex-1 overflow-y-auto p-5 min-h-0">
              {/* ---- Step 1 ---- */}
              {formStep === 1 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {/* Left column */}
                  <div className="space-y-4">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                        <label className="label" style={{ margin: 0 }}>{t('inv.number')}</label>
                        {!editMode && (
                          <span
                            title="Številka bo potrjena ob shranjevanju / Il numero sarà confermato al salvataggio"
                            style={{ cursor: 'help', color: '#6b8f75', lineHeight: 1, display: 'flex' }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
                            </svg>
                          </span>
                        )}
                      </div>
                      {editMode ? (
                        <input value={form.invoiceNumber} readOnly className="input-field bg-gray-50 cursor-not-allowed" />
                      ) : (
                        <div style={{
                          padding: '8px 14px',
                          border: '1px solid #a8d4b3',
                          borderRadius: '8px',
                          background: '#f0fdf4',
                          fontFamily: 'monospace',
                          color: '#1a4731',
                          fontWeight: '700',
                          minHeight: '36px',
                          display: 'flex',
                          alignItems: 'center',
                        }}>
                          {hasReservedNum ? reservedInvoiceNum : (peekedInvoiceNum || '…')}
                        </div>
                      )}
                    </div>
                    <div>
                      <label className="label">{t('inv.date')}</label>
                      <input
                        type="date"
                        value={form.invoiceDate}
                        onChange={(e) => handleInvoiceDateChange(e.target.value)}
                        className="input-field"
                      />
                    </div>
                    <div>
                      <label className="label">{t('inv.billing_month')}</label>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <div style={{ position: 'relative', flex: 2 }}>
                          <select
                            value={billingMonth}
                            onChange={e => setBillingMonth(Number(e.target.value))}
                            style={{
                              appearance: 'none',
                              WebkitAppearance: 'none',
                              padding: '8px 32px 8px 12px',
                              border: '1px solid #a8d4b3',
                              borderRadius: '8px',
                              fontSize: '13px',
                              color: '#1c2b22',
                              background: 'white',
                              cursor: 'pointer',
                              outline: 'none',
                              width: '100%',
                            }}
                          >
                            {billingMonths.map(m => (
                              <option key={m.value} value={m.value}>
                                {language === 'sl' ? m.sl : m.it}
                              </option>
                            ))}
                          </select>
                          <ChevronDown size={14} strokeWidth={1.5} style={{
                            position: 'absolute', right: '10px', top: '50%',
                            transform: 'translateY(-50%)', pointerEvents: 'none', color: '#6b8f75',
                          }} />
                        </div>
                        <div style={{ position: 'relative', flex: 1 }}>
                          <select
                            value={billingYear}
                            onChange={e => setBillingYear(Number(e.target.value))}
                            style={{
                              appearance: 'none',
                              WebkitAppearance: 'none',
                              padding: '8px 32px 8px 12px',
                              border: '1px solid #a8d4b3',
                              borderRadius: '8px',
                              fontSize: '13px',
                              color: '#1c2b22',
                              background: 'white',
                              cursor: 'pointer',
                              outline: 'none',
                              width: '100%',
                            }}
                          >
                            {billingYears.map(y => (
                              <option key={y} value={y}>{y}</option>
                            ))}
                          </select>
                          <ChevronDown size={14} strokeWidth={1.5} style={{
                            position: 'absolute', right: '10px', top: '50%',
                            transform: 'translateY(-50%)', pointerEvents: 'none', color: '#6b8f75',
                          }} />
                        </div>
                      </div>
                    </div>
                    <div>
                      <label className="label">{t('inv.type')}</label>
                      <div className="flex flex-wrap gap-2 mt-1">
                        {INVOICE_TYPES.map((type) => (
                          <button
                            key={type}
                            onClick={() => handleTypeChange(type)}
                            className={`px-3 py-1.5 rounded-10 text-xs font-medium border transition-colors ${form.invoiceType === type ? 'bg-primary text-white border-primary' : 'border-accent-muted text-text-muted hover:border-primary hover:text-primary'}`}
                          >
                            {t(`inv.type_${type}`)}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <label className="label">{t('inv.period')}</label>
                      <input
                        value={form.servicePeriod}
                        onChange={(e) => setForm((f) => ({ ...f, servicePeriod: e.target.value }))}
                        className="input-field"
                        placeholder="e.g. Marzo 2026"
                      />
                    </div>
                  </div>

                  {/* Right column */}
                  <div className="space-y-4">
                    <div>
                      <label className="label">{t('inv.client')}</label>
                      <Select
                        value={form.clientId}
                        onChange={handleClientSelect}
                        error={clientError}
                        placeholder="— izberite stranko —"
                        searchable
                        searchPlaceholder="Išči stranko..."
                        emptyLabel="Ni zadetkov"
                        options={clients.map((c) => ({
                          value: c.id,
                          label: clientDisplayName(c),
                          sublabel: c.city ?? undefined,
                          searchText: `${c.company_name ?? ''} ${c.company_name_additional ?? ''}`,
                        }))}
                      />
                      {clientError && (
                        <p className="mt-1 text-xs text-danger">{t('inv.client_required')}</p>
                      )}
                      {/* VIES status */}
                      {form.clientId && form.viesStatus !== 'idle' && (
                        <div className="mt-1 text-xs flex items-center gap-1">
                          {form.viesStatus === 'checking' && (
                            <>
                              <span className="spinner w-3 h-3" />
                              <span className="text-text-muted">{t('inv.vies_checking')}</span>
                            </>
                          )}
                          {form.viesStatus === 'valid' && (
                            <>
                              <CheckCircle size={13} strokeWidth={1.8} className="text-green-600" />
                              <span className="text-green-600">{t('inv.vies_valid_rc')}</span>
                            </>
                          )}
                          {form.viesStatus === 'invalid' && (
                            <>
                              <AlertTriangle size={13} strokeWidth={1.8} className="text-amber-600" />
                              <span className="text-amber-600">{t('inv.vies_invalid_vat')}</span>
                            </>
                          )}
                          {form.viesStatus === 'unavailable' && !form.rcManualOff && !form.vatOverride && (
                            <div className="flex items-center gap-2 flex-wrap w-full px-2.5 py-2 rounded border border-amber-300 bg-amber-50 text-amber-800">
                              <AlertTriangle size={14} strokeWidth={1.8} className="flex-shrink-0" />
                              <span className="flex-1 min-w-[180px]">
                                {t('inv.vies_unavailable').replace('{code}', form.viesCode)}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  const client = clients.find((c) => c.id === form.clientId);
                                  if (client) recomputeAutoVat(client, false);
                                }}
                                className="px-2 py-1 rounded border border-amber-300 bg-white font-medium hover:bg-amber-100"
                              >
                                {t('inv.vies_retry')}
                              </button>
                            </div>
                          )}
                          {form.viesStatus === 'not_applicable' && (
                            <span className="text-text-muted">{t('inv.vies_domestic')}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div>
                      <label className="label">{t('inv.vehicle')}</label>
                      <Select
                        value={form.vehicleId}
                        onChange={handleVehicleSelect}
                        disabled={!form.clientId}
                        placeholder="— izberite vozilo —"
                        emptyLabel="Ni vozil"
                        options={filteredVehicles.map((v) => ({
                          value: v.id,
                          label: v.vehicle_name || v.registration_number,
                          sublabel: v.vehicle_name ? v.registration_number : undefined,
                        }))}
                      />
                    </div>
                    {/* VAT badge + inline override editor */}
                    {vatEditing ? (
                      // Inline edit UI (stays in place, no extra modal)
                      <div className="flex flex-col gap-2 p-2.5 rounded border border-accent-soft bg-surface-soft">
                        {/* Step A — choose RC / VAT % */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() => { setVatDraftMode('rc'); setVatDraftExceptionId(null); }}
                            className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                              vatDraftMode === 'rc'
                                ? 'bg-amber-100 text-amber-700 border-amber-300'
                                : 'bg-white text-text-muted border-accent-soft hover:border-amber-300'
                            }`}
                          >
                            {t('inv.rc_automatic')}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setVatDraftMode('full'); setVatDraftExceptionId(null); }}
                            className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                              vatDraftMode === 'full'
                                ? 'bg-green-100 text-green-700 border-green-300'
                                : 'bg-white text-text-muted border-accent-soft hover:border-green-300'
                            }`}
                          >
                            22%
                          </button>
                          <button
                            type="button"
                            onClick={() => setVatDraftMode('zero')}
                            className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                              vatDraftMode === 'zero'
                                ? 'bg-amber-100 text-amber-700 border-amber-300'
                                : 'bg-white text-text-muted border-accent-soft hover:border-amber-300'
                            }`}
                          >
                            0%
                          </button>
                          {/* Step C — confirm / cancel */}
                          <button
                            type="button"
                            disabled={
                              vatDraftMode === 'zero' &&
                              (!vatDraftExceptionId ||
                                (vatDraftExceptionId === VAT_EXCEPTION_CUSTOM_ID && !vatDraftCustomText.trim()))
                            }
                            onClick={() => {
                              if (vatDraftMode === 'rc') {
                                const client = clients.find((c) => c.id === form.clientId);
                                if (client) {
                                  recomputeAutoVat(client, false);
                                } else {
                                  setForm((f) => ({
                                    ...f,
                                    isReverseCharge: false,
                                    rcManualOff: false,
                                    vatOverride: false,
                                    vatExceptionId: null,
                                    vatExceptionCustomText: null,
                                  }));
                                }
                              } else if (vatDraftMode === 'full') {
                                cancelPendingVies();
                                setForm((f) => ({
                                  ...f,
                                  isReverseCharge: false,
                                  rcManualOff: true,
                                  viesStatus: f.viesStatus === 'checking' ? 'idle' : f.viesStatus,
                                  vatOverride: false,
                                  vatExceptionId: null,
                                  vatExceptionCustomText: null,
                                }));
                              } else {
                                cancelPendingVies();
                                setForm((f) => ({
                                  ...f,
                                  isReverseCharge: false,
                                  rcManualOff: true,
                                  viesStatus: f.viesStatus === 'checking' ? 'idle' : f.viesStatus,
                                  vatOverride: true,
                                  vatExceptionId: vatDraftExceptionId,
                                  vatExceptionCustomText:
                                    vatDraftExceptionId === VAT_EXCEPTION_CUSTOM_ID
                                      ? vatDraftCustomText.trim()
                                      : null,
                                }));
                              }
                              setVatEditing(false);
                            }}
                            className="ml-1 p-1 rounded text-green-700 hover:bg-green-100 disabled:opacity-40 disabled:cursor-not-allowed"
                            title="Potrdi"
                          >
                            <Check size={14} strokeWidth={2.2} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setVatEditing(false)}
                            className="p-1 rounded text-text-muted hover:bg-accent-soft"
                            title="Prekliči"
                          >
                            <X size={14} strokeWidth={2.2} />
                          </button>
                        </div>
                        {/* Step B — choose exception article when 0% */}
                        {vatDraftMode === 'zero' && (
                          <Select
                            value={vatDraftExceptionId ?? ''}
                            onChange={(v) => setVatDraftExceptionId(v || null)}
                            compact
                            placeholder="— izberite stavek —"
                            options={[
                              ...VAT_EXCEPTION_TEXTS.map((ex) => ({
                                value: ex.id,
                                label: ex.full,
                              })),
                              { value: VAT_EXCEPTION_CUSTOM_ID, label: '✏️ Vnesi lasten stavek...' },
                              { value: VAT_EXCEPTION_NONE_ID, label: t('inv.vat_exception_none') },
                            ]}
                          />
                        )}
                        {vatDraftMode === 'zero' && vatDraftExceptionId === VAT_EXCEPTION_CUSTOM_ID && (
                          <textarea
                            value={vatDraftCustomText}
                            onChange={(e) => setVatDraftCustomText(e.target.value)}
                            rows={2}
                            placeholder="Vnesite besedilo izjeme DDV..."
                            className="w-full px-3 py-1.5 text-xs border border-accent-muted rounded-10 bg-surface text-text-dark placeholder-text-muted focus:outline-none focus:ring-2 focus:ring-accent focus:border-accent"
                          />
                        )}
                      </div>
                    ) : form.isReverseCharge && !form.rcManualOff ? (
                      // Automatic reverse charge, with pencil to manually switch to 22%/0%.
                      <div className="flex items-center gap-2">
                        <span className="px-2 py-1 bg-amber-100 text-amber-700 text-xs font-medium rounded">
                          {t('inv.reverse_charge')}
                        </span>
                        <span className="text-xs text-text-muted">{t('inv.vies_reason_valid')}</span>
                        {form.clientId && (
                          <button
                            type="button"
                            onClick={() => {
                              setVatDraftMode('rc');
                              setVatDraftExceptionId(form.vatExceptionId);
                              setVatDraftCustomText(form.vatExceptionCustomText ?? '');
                              setVatEditing(true);
                            }}
                            className="p-1 rounded text-text-muted hover:bg-accent-soft"
                            title="Uredi DDV"
                          >
                            <Pencil size={14} strokeWidth={1.8} />
                          </button>
                        )}
                      </div>
                    ) : (
                      // Read-only badge with pencil (only once client + vehicle known)
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-2">
                          {form.vatOverride ? (
                            <span className="px-2 py-1 bg-amber-100 text-amber-700 text-xs font-medium rounded">
                              DDV 0%
                            </span>
                          ) : vatUndecided ? (
                            <span className="px-2 py-1 bg-amber-100 text-amber-700 text-xs font-medium rounded">
                              {t('inv.vat_undecided')}
                            </span>
                          ) : (
                            <span className="px-2 py-1 bg-green-100 text-green-700 text-xs font-medium rounded">
                              IVA 22%
                            </span>
                          )}
                          {form.clientId && (
                            <button
                              type="button"
                              onClick={() => {
                                setVatDraftMode(form.vatOverride ? 'zero' : 'full');
                                setVatDraftExceptionId(form.vatExceptionId);
                                setVatDraftCustomText(form.vatExceptionCustomText ?? '');
                                setVatEditing(true);
                              }}
                              className="p-1 rounded text-text-muted hover:bg-accent-soft"
                              title="Uredi DDV"
                            >
                              <Pencil size={14} strokeWidth={1.8} />
                            </button>
                          )}
                        </div>
                        {form.vatOverride && form.vatExceptionId && form.vatExceptionId !== VAT_EXCEPTION_NONE_ID && (
                          <span className="text-xs text-text-muted">
                            {form.vatExceptionId === VAT_EXCEPTION_CUSTOM_ID
                              ? 'Lasten stavek'
                              : VAT_EXCEPTION_TEXTS.find((e) => e.id === form.vatExceptionId)?.short}
                          </span>
                        )}
                      </div>
                    )}
                    <div>
                      <label className="label">{t('inv.due_date')}</label>
                      <input
                        type="date"
                        value={form.dueDate}
                        onChange={(e) => setForm((f) => ({ ...f, dueDate: e.target.value }))}
                        className="input-field"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* ---- Step 2 ---- */}
              {formStep === 2 && (
                <div className="space-y-4">
                  {/* Input language selector */}
                  <div className="flex items-center gap-2 text-xs text-text-muted">
                    <span>Lingua input / Jezik vnosa:</span>
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, inputLanguage: 'IT' }))}
                      className={`px-2.5 py-1 rounded-full border text-xs font-medium transition-colors ${
                        form.inputLanguage === 'IT'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-text-muted border-accent-soft hover:border-blue-400'
                      }`}
                    >
                      🇮🇹 Italiano
                    </button>
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, inputLanguage: 'SL' }))}
                      className={`px-2.5 py-1 rounded-full border text-xs font-medium transition-colors ${
                        form.inputLanguage === 'SL'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-text-muted border-accent-soft hover:border-blue-400'
                      }`}
                    >
                      🇸🇮 Slovensko
                    </button>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-accent-soft">
                          <th className="text-left py-2 pr-2 text-xs font-medium text-text-muted w-6">#</th>
                          <th className="text-left py-2 pr-2 text-xs font-medium text-text-muted w-20">
                            {t('inv.col_code')}
                          </th>
                          <th className="text-left py-2 pr-2 text-xs font-medium text-text-muted">{t('inv.col_desc')}</th>
                          <th className="text-center py-2 pr-2 text-xs font-medium text-text-muted w-16">{t('inv.col_qty')}</th>
                          <th className="text-right py-2 pr-2 text-xs font-medium text-text-muted w-24">{t('inv.col_price')}</th>
                          <th className="text-right py-2 pr-2 text-xs font-medium text-text-muted w-24">{t('inv.col_total')}</th>
                          <th className="text-center py-2 pr-2 text-xs font-medium text-text-muted w-20">{t('inv.col_type')}</th>
                          <th className="text-center py-2 pr-2 text-xs font-medium text-text-muted w-8" title="Mostra traduzione / Pokazi prevod">TR</th>
                          <th className="w-8" />
                        </tr>
                      </thead>
                      <tbody>
                        {form.items.map((item, idx) => (
                          <tr key={item.id} className="border-b border-gray-50">
                            <td className="py-1.5 pr-2 text-text-muted text-xs">{idx + 1}</td>
                            <td className="py-1.5 pr-2">
                              <CodeInput
                                value={item.code || ''}
                                codes={invoiceCodes}
                                onChange={(val) => setForm((f) => ({
                                  ...f,
                                  items: f.items.map((i) => i.id === item.id ? { ...i, code: val } : i),
                                }))}
                                onCodeSelect={(selected) => setForm((f) => ({
                                  ...f,
                                  items: f.items.map((i) => i.id === item.id
                                    ? { ...i, code: selected.code, description: selected.description_it }
                                    : i),
                                }))}
                              />
                            </td>
                            <td className="py-1.5 pr-2">
                              <textarea
                                value={item.description}
                                onChange={(e) => setForm((f) => ({
                                  ...f,
                                  items: f.items.map((i) => {
                                    if (i.id !== item.id) return i;
                                    const newDesc = e.target.value;
                                    if (i.code && i.description !== newDesc) {
                                      return { ...i, description: newDesc, code: '' };
                                    }
                                    return { ...i, description: newDesc };
                                  }),
                                }))}
                                rows={1}
                                className="input-field py-1 text-sm w-full resize-none"
                              />
                            </td>
                            <td className="py-1.5 pr-2">
                              {item.line_type === 'item' ? (
                                <input
                                  type="number"
                                  value={item.quantity}
                                  min={1}
                                  onChange={(e) => setForm((f) => ({
                                    ...f,
                                    items: f.items.map((i) => i.id === item.id ? { ...i, quantity: Number(e.target.value) } : i),
                                  }))}
                                  className="input-field py-1 text-sm text-center w-full"
                                />
                              ) : <span className="text-xs text-text-muted text-center block">—</span>}
                            </td>
                            <td className="py-1.5 pr-2">
                              {item.line_type === 'item' ? (
                                <input
                                  type="number"
                                  value={item.unit_price}
                                  step={0.01}
                                  onChange={(e) => setForm((f) => ({
                                    ...f,
                                    items: f.items.map((i) => i.id === item.id ? { ...i, unit_price: Number(e.target.value) } : i),
                                  }))}
                                  className="input-field py-1 text-sm text-right w-full no-spinner"
                                />
                              ) : <span className="text-xs text-text-muted text-right block">—</span>}
                            </td>
                            <td className="py-1.5 pr-2 text-right text-sm text-text-muted">
                              {item.line_type === 'item' ? `€ ${formatCurrency(item.quantity * item.unit_price)}` : '—'}
                            </td>
                            <td className="py-1.5 pr-2">
                              <div style={{ position: 'relative', minWidth: '90px' }}>
                                <select
                                  value={item.line_type}
                                  onChange={(e) => setForm((f) => ({
                                    ...f,
                                    items: f.items.map((i) => i.id === item.id ? { ...i, line_type: e.target.value as FormItem['line_type'] } : i),
                                  }))}
                                  style={{
                                    appearance: 'none',
                                    WebkitAppearance: 'none',
                                    width: '100%',
                                    padding: '4px 28px 4px 10px',
                                    border: '1px solid #a8d4b3',
                                    borderRadius: '6px',
                                    fontSize: '12px',
                                    color: '#1c2b22',
                                    background: 'white',
                                    cursor: 'pointer',
                                    outline: 'none',
                                  }}
                                >
                                  <option value="item">{t('settings.line_type_item')}</option>
                                  <option value="text">{t('settings.line_type_text')}</option>
                                  <option value="space">{t('settings.line_type_space')}</option>
                                </select>
                                <ChevronDown
                                  size={12}
                                  strokeWidth={1.5}
                                  style={{
                                    position: 'absolute',
                                    right: '8px',
                                    top: '50%',
                                    transform: 'translateY(-50%)',
                                    pointerEvents: 'none',
                                    color: '#6b8f75',
                                  }}
                                />
                              </div>
                            </td>
                            <td className="py-1.5 pr-2 text-center">
                              {(item.line_type === 'item' || item.line_type === 'text') && (
                                <button
                                  type="button"
                                  title={item.show_translation ? 'Nascondi traduzione / Skrij prevod' : 'Mostra traduzione / Pokazi prevod'}
                                  onClick={() => setForm((f) => ({
                                    ...f,
                                    items: f.items.map((i) => i.id === item.id ? { ...i, show_translation: !i.show_translation } : i),
                                  }))}
                                  className={`p-1 rounded text-xs font-medium transition-colors ${
                                    item.show_translation
                                      ? 'bg-primary/10 text-primary'
                                      : 'bg-gray-100 text-text-muted'
                                  }`}
                                >
                                  {item.show_translation ? '🌐' : '—'}
                                </button>
                              )}
                            </td>
                            <td className="py-1.5">
                              <div className="flex flex-col gap-0.5">
                                <button
                                  onClick={() => setForm((f) => {
                                    const items = [...f.items];
                                    if (idx === 0) return f;
                                    [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]];
                                    return { ...f, items };
                                  })}
                                  className="p-0.5 text-text-muted hover:text-primary"
                                  disabled={idx === 0}
                                >
                                  <ChevronUp size={12} />
                                </button>
                                <button
                                  onClick={() => setForm((f) => {
                                    const items = [...f.items];
                                    if (idx === items.length - 1) return f;
                                    [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]];
                                    return { ...f, items };
                                  })}
                                  className="p-0.5 text-text-muted hover:text-primary"
                                  disabled={idx === form.items.length - 1}
                                >
                                  <ChevronDown size={12} />
                                </button>
                              </div>
                            </td>
                            <td className="py-1.5">
                              <button
                                onClick={() => setForm((f) => ({ ...f, items: f.items.filter((i) => i.id !== item.id) }))}
                                className="p-1 text-text-muted hover:text-danger transition-colors"
                              >
                                <Trash2 size={14} />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <button
                    onClick={() => setForm((f) => ({
                      ...f,
                      items: [...f.items, { id: newItemId(), code: '', description: '', quantity: 1, unit_price: 0, line_type: 'item', show_translation: true }],
                    }))}
                    className="btn-secondary text-sm flex items-center gap-1.5"
                  >
                    <Plus size={14} />
                    {t('inv.add_item')}
                  </button>

                  {/* Live totals bar */}
                  <div className="sticky bottom-0 bg-white border-t border-accent-soft -mx-5 px-5 py-3 flex items-center justify-end gap-6 text-sm">
                    <span className="text-text-muted">
                      {t('inv.subtotal')}: <strong className="text-text-dark">€ {formatCurrency(formTotals.subtotal)}</strong>
                    </span>
                    <span className="text-text-muted">
                      {form.isReverseCharge ? t('inv.reverse_charge') : form.vatOverride ? 'DDV 0%' : `IVA ${22}%`}:{' '}
                      <strong className="text-text-dark">€ {formatCurrency(formTotals.vatAmount)}</strong>
                    </span>
                    <span className="text-text-muted">
                      {t('inv.total')}: <strong className="text-primary text-base">€ {formatCurrency(formTotals.total)}</strong>
                    </span>
                  </div>

                  {/* Payment schedule */}
                  {(form.invoiceType === 'insurance' || form.invoiceType === 'deposit') && (
                    <div className="border-t border-accent-soft pt-4">
                      <div className="flex items-center gap-3 mb-3">
                        <label className="section-title text-sm">{t('inv.payment_schedule')}</label>
                        <button
                          onClick={() => setForm((f) => ({ ...f, usePaymentSchedule: !f.usePaymentSchedule }))}
                          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${form.usePaymentSchedule ? 'bg-primary' : 'bg-gray-200'}`}
                        >
                          <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${form.usePaymentSchedule ? 'translate-x-4' : 'translate-x-1'}`} />
                        </button>
                      </div>
                      {form.usePaymentSchedule && (
                        <div className="space-y-2">
                          {form.paymentSchedules.map((sched) => (
                            <div key={sched.id} className="flex items-center gap-2">
                              <input
                                type="date"
                                value={sched.due_date}
                                onChange={(e) => setForm((f) => ({
                                  ...f,
                                  paymentSchedules: f.paymentSchedules.map((s) => s.id === sched.id ? { ...s, due_date: e.target.value } : s),
                                }))}
                                className="input-field flex-1"
                              />
                              <input
                                type="number"
                                value={sched.amount}
                                step={0.01}
                                onChange={(e) => setForm((f) => ({
                                  ...f,
                                  paymentSchedules: f.paymentSchedules.map((s) => s.id === sched.id ? { ...s, amount: Number(e.target.value) } : s),
                                }))}
                                className="input-field w-28 text-right"
                                placeholder="€"
                              />
                              <button
                                onClick={() => setForm((f) => ({ ...f, paymentSchedules: f.paymentSchedules.filter((s) => s.id !== sched.id) }))}
                                className="p-1 text-text-muted hover:text-danger"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          ))}
                          <button
                            onClick={() => setForm((f) => ({
                              ...f,
                              paymentSchedules: [...f.paymentSchedules, { id: newItemId(), due_date: '', amount: 0 }],
                            }))}
                            className="btn-secondary text-sm flex items-center gap-1.5"
                          >
                            <Plus size={14} /> Aggiungi rata
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* ---- Step 3 ---- */}
              {formStep === 3 && (
                <div className="h-full min-h-96">
                  {formPdfLoading ? (
                    <div className="flex items-center justify-center h-96">
                      <span className="spinner" />
                    </div>
                  ) : pdfPreviewUrl ? (
                    <PdfPreviewContent pdfUrl={pdfPreviewUrl} t={t} />
                  ) : (
                    <div className="flex items-center justify-center h-96 text-text-muted text-sm">
                      {t('error.pdf_failed')}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Modal footer */}
            <div className="flex items-center justify-between px-5 py-3 border-t border-accent-soft flex-shrink-0">
              <div>
                {formStep > 1 && (
                  <button onClick={() => setFormStep((s) => s - 1)} className="btn-secondary text-sm">
                    {t('btn.back')}
                  </button>
                )}
              </div>
              <div className="flex gap-3">
                {formStep < 3 && (
                  <button
                    onClick={() => formStep === 2 ? goToStep3() : handleNextStep1()}
                    className="btn-primary text-sm"
                  >
                    {t('btn.next')}
                  </button>
                )}
                {formStep === 3 && !editMode && (
                  <>
                    <button
                      onClick={handleSaveDraft}
                      disabled={savingDraft}
                      className="btn-secondary text-sm"
                      style={{ background: '#f3f4f6', color: '#374151' }}
                    >
                      {savingDraft ? t('common.loading') : `💾 ${t('inv.save_draft')}`}
                    </button>
                    <button
                      onClick={handleSaveConfirmed}
                      disabled={savingDraft}
                      className="btn-secondary text-sm"
                      style={{ background: 'var(--color-accent-soft)', color: 'var(--color-primary)', border: '1px solid var(--color-accent)' }}
                    >
                      {savingDraft ? t('common.loading') : `✓ ${t('inv.save_confirmed')}`}
                    </button>
                    <button
                      onClick={handleSaveAndSend}
                      disabled={savingDraft}
                      className="btn-primary text-sm"
                    >
                      {savingDraft ? t('common.loading') : `✓ ${t('inv.save_and_send')}`}
                    </button>
                  </>
                )}
                {formStep === 3 && editMode && (
                  <button
                    onClick={handleSaveEdit}
                    disabled={savingDraft}
                    className="btn-primary text-sm"
                  >
                    {savingDraft ? t('common.loading') : `💾 ${t('inv.save_changes')}`}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ---- Reminder confirm modal ---- */}
      {reminderTarget && (
        <ReminderConfirmModal
          invoice={reminderTarget}
          reminderLevel={reminderLevelTarget}
          sending={sendingReminder}
          onClose={() => setReminderTarget(null)}
          onConfirm={handleSendReminder}
        />
      )}

      {/* ---- Leave confirmation dialog ---- */}
      {showLeaveConfirm && (
        <div className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4">
          <div className="bg-white rounded-10 shadow-2xl p-6 max-w-sm w-full animate-slideIn">
            <h3 className="section-title mb-2">{t('inv.leave_confirm_title')}</h3>
            <p className="text-sm text-text-muted mb-5">{t('inv.leave_confirm_body')}</p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setShowLeaveConfirm(false)}
                className="btn-secondary text-sm"
              >
                {t('inv.leave_stay')}
              </button>
              <button
                onClick={closeManualForm}
                className="btn-danger text-sm"
              >
                {t('inv.leave_exit')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
