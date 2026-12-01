import React, { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  PencilSquareIcon,
  TrashIcon,
  PlusIcon,
  ChartPieIcon,
  BanknotesIcon,
  BookOpenIcon,
  ChartBarIcon,
  Cog6ToothIcon,
  DocumentCheckIcon,
  ReceiptRefundIcon,
  ArrowUturnLeftIcon,
} from '@heroicons/react/24/outline'
import { NavLink, useLocation, useSearchParams } from 'react-router-dom'
import { toast } from 'react-hot-toast'
import { Button } from '../../components/button'
import { Input } from '../../components/input'
import { Select } from '../../components/select'
import { Autocomplete } from '../../components/autocomplete'
import { schoolFeeService } from '../../services/schoolFeeService'
import { schoolFeeDefaultService } from '../../services/schoolFeeDefaultService'
import { studentService } from '../../services/studentService'
import { institutionService } from '../../services/institutionService'
import { studentPaymentService } from '../../services/studentPaymentService'
import { studentFinanceService } from '../../services/studentFinanceService'
import { studentDiscountService } from '../../services/studentDiscountService'
import { gradeLevelDiscountService } from '../../services/gradeLevelDiscountService'
import { defaultDiscountService } from '../../services/defaultDiscountService'
import { studentAdditionalFeeService } from '../../services/studentAdditionalFeeService'
import { studentFeeService } from '../../services/studentFeeService'
import { paymentVoidService } from '../../services/paymentVoidService'
import { paymentPlanService } from '../../services/paymentPlanService'
import { paymentReceiptService } from '../../services/paymentReceiptService'
import { useAuth } from '../../hooks/useAuth'
import { useInstitutionLogo } from '../../hooks/useInstitutionLogo'
import { usePermissions } from '../../hooks/usePermissions'
import { PaymentPlanPicker } from '../../components/payment-plan-picker'
import { PaymentPlanHistoryTable } from '../../components/payment-plan-history-table'
import DashboardStudentsView from './DashboardStudentsView'
import CollectionsView from './CollectionsView'
import ReceiptApprovalsView from './ReceiptApprovalsView'
import { PAYMENT_METHOD_OPTIONS } from './paymentMethods'
import { planGeneralSplit } from './generalPaymentSplit'
import DiscountsView from './DiscountsView'
import DefaultDiscountsView from './DefaultDiscountsView'
import StudentFeesView from './StudentFeesView'
import SiblingDiscountsView from './SiblingDiscountsView'
import ReceiptBuilderView from './ReceiptBuilderView'
import ReceiptPrintModal from './ReceiptPrintModal'
import NoticeOfAccountModal from './NoticeOfAccountModal'
import BillingStatementModal from './BillingStatementModal'
import DataClearingView from './DataClearingView'
import FeeNamingView from './FeeNamingView'
import type { SchoolFee, SchoolFeeDefault, DefaultDiscount, StudentFee, Student, CreateStudentDiscountData, CreateStudentAdditionalFeeData, CreatePaymentTransactionData, PaymentReceiptSubmission, PaymentTransaction, StudentLedgerEntry, PaymentVoidStatus, FeeBillingType, UpdateReceiptPaymentDetailsData, UserInstitution } from '../../types'

const BILLING_TYPE_LABELS: Record<FeeBillingType, string> = {
  cash: 'Cash Basis',
  installment: 'Installment Plan',
}

const BILLING_TYPE_OPTIONS = [
  { value: 'cash', label: 'Cash Basis (collected on its own)' },
  { value: 'installment', label: 'Installment Plan (added to the schedule)' },
]

const LEDGER_TYPE_ORDER: StudentLedgerEntry['type'][] = ['balance_forward', 'charge', 'discount', 'payment']

interface LedgerEntryGroup<T> {
  key: string
  label: string
  entries: { entry: StudentLedgerEntry; index: number }[]
  children: T[]
}

// Groups the ledger's entries by type, then OR number, then date. Each group keeps the
// order its first entry appeared in, so the ledger still reads chronologically within it.
// The original index is carried along because it is part of each row's key.
function groupLedgerEntries(entries: StudentLedgerEntry[]) {
  const byKey = <T,>(
    items: { entry: StudentLedgerEntry; index: number }[],
    keyOf: (entry: StudentLedgerEntry) => string,
    labelOf: (key: string) => string,
    childrenOf: (items: { entry: StudentLedgerEntry; index: number }[]) => T[]
  ): LedgerEntryGroup<T>[] => {
    const groups = new Map<string, { entry: StudentLedgerEntry; index: number }[]>()
    for (const item of items) {
      const key = keyOf(item.entry)
      groups.set(key, [...(groups.get(key) ?? []), item])
    }
    return [...groups].map(([key, groupItems]) => ({
      key,
      label: labelOf(key),
      entries: groupItems,
      children: childrenOf(groupItems),
    }))
  }

  const byDate = (items: { entry: StudentLedgerEntry; index: number }[]) =>
    byKey<never>(items, (entry) => entry.date ?? '', (key) => key || 'No date', () => [])
  const byOrNumber = (items: { entry: StudentLedgerEntry; index: number }[]) =>
    byKey(items, (entry) => entry.or_number?.trim() ?? '', (key) => (key ? `OR ${key}` : 'No OR Number'), byDate)

  return byKey(
    entries.map((entry, index) => ({ entry, index })),
    (entry) => entry.type,
    (key) => key.replace('_', ' '),
    byOrNumber
  ).sort(
    (a, b) =>
      LEDGER_TYPE_ORDER.indexOf(a.key as StudentLedgerEntry['type']) -
      LEDGER_TYPE_ORDER.indexOf(b.key as StudentLedgerEntry['type'])
  )
}

const sumLedgerAmounts = (items: { entry: StudentLedgerEntry }[]) =>
  items.reduce((sum, { entry }) => (entry.voided ? sum : sum + Number(entry.amount)), 0)

type FinanceView =
  | 'dashboard'
  | 'school-fees'
  | 'default-amounts'
  | 'student-fees'
  | 'cashiering'
  | 'ledger'
  | 'collections'
  | 'discounts'
  | 'default-discounts'
  | 'sibling-discounts'
  | 'receipt-builder'
  | 'receipt-approvals'
  | 'void-requests'
  | 'fee-naming'
  | 'data-clearing'

const SETUP_VIEWS: FinanceView[] = [
  'school-fees',
  'default-amounts',
  'student-fees',
  'discounts',
  'default-discounts',
  'sibling-discounts',
  'receipt-builder',
  'fee-naming',
  'data-clearing',
]

interface FinanceNavItem {
  label: string
  to: string
  end?: boolean
  icon: React.ComponentType<React.SVGProps<SVGSVGElement>>
  views: FinanceView[]
  requiresVoidAccess?: boolean
}

const PRIMARY_NAV: FinanceNavItem[] = [
  { label: 'Dashboard', to: '/finance', end: true, icon: ChartPieIcon, views: ['dashboard'] },
  { label: 'Cashiering', to: '/finance/cashiering', icon: BanknotesIcon, views: ['cashiering'] },
  { label: 'Ledger', to: '/finance/ledger', icon: BookOpenIcon, views: ['ledger'] },
  { label: 'Collections', to: '/finance/collections', icon: ChartBarIcon, views: ['collections'] },
  {
    label: 'Receipt Approvals',
    to: '/finance/receipt-approvals',
    icon: DocumentCheckIcon,
    views: ['receipt-approvals'],
  },
  {
    label: 'Void Requests',
    to: '/finance/void-requests',
    icon: ReceiptRefundIcon,
    views: ['void-requests'],
    requiresVoidAccess: true,
  },
  { label: 'Setup', to: '/finance/school-fees', icon: Cog6ToothIcon, views: SETUP_VIEWS },
]

const SETUP_NAV: {
  label: string
  to: string
  view: FinanceView
  requiresClearData?: boolean
  requiresNameFees?: boolean
}[] = [
  { label: 'School Fees', to: '/finance/school-fees', view: 'school-fees' },
  { label: 'School Fees Amounts', to: '/finance/default-amounts', view: 'default-amounts' },
  { label: 'Student Fees', to: '/finance/student-fees', view: 'student-fees' },
  { label: 'Grade Level Discounts', to: '/finance/discounts', view: 'discounts' },
  { label: 'Default Discounts', to: '/finance/default-discounts', view: 'default-discounts' },
  { label: 'Sibling Discounts', to: '/finance/sibling-discounts', view: 'sibling-discounts' },
  { label: 'Receipt Builder', to: '/finance/receipt-builder', view: 'receipt-builder' },
  { label: 'Fee Naming', to: '/finance/fee-naming', view: 'fee-naming', requiresNameFees: true },
  // Last in the row, and only for a role holding the ability: this is the one
  // Finance action with no undo.
  { label: 'Data Clearing', to: '/finance/data-clearing', view: 'data-clearing', requiresClearData: true },
]

const VIEW_SUBTITLES: Record<FinanceView, string> = {
  dashboard: 'Total payable and remaining balance per student, by grade level.',
  cashiering: 'Search for a student, take payments, and print official receipts.',
  ledger: "Review a student's charges, payments, discounts, and running balance.",
  collections: 'View payment collections by month or quarter for the school year.',
  'receipt-approvals': 'Verify student-uploaded payment receipts and post approved payments.',
  'void-requests': 'Request and approve voiding of posted payments.',
  'school-fees': 'Define the fee types your school charges.',
  'default-amounts': 'Set default fee amounts per grade level and academic year.',
  'student-fees': 'Maintain reusable student fees that can be searched and added from the ledger.',
  discounts: 'Apply discounts in bulk to every student in a grade level.',
  'default-discounts': 'Maintain reusable discount templates for the cashier and ledger.',
  'sibling-discounts': "Link students as siblings and apply each sibling's own discount for the academic year.",
  'receipt-builder': 'Customize the layout of printed receipts.',
  'fee-naming':
    'Rewrite collections posted as General / Other so they name the fees the ledger already shares them across. Moves no balance, and can be undone.',
  'data-clearing':
    'Permanently delete a year\'s finance records. Payment plans, announcements and disbursements are never touched.',
}

const Finance: React.FC = () => {
  const queryClient = useQueryClient()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const view = useMemo<FinanceView>(() => {
    const pathname = location.pathname
    if (pathname.endsWith('/school-fees')) return 'school-fees'
    if (pathname.endsWith('/default-amounts')) return 'default-amounts'
    if (pathname.endsWith('/student-fees')) return 'student-fees'
    if (pathname.endsWith('/cashiering')) return 'cashiering'
    if (pathname.endsWith('/ledger')) return 'ledger'
    if (pathname.endsWith('/collections')) return 'collections'
    if (pathname.endsWith('/default-discounts')) return 'default-discounts'
    if (pathname.endsWith('/sibling-discounts')) return 'sibling-discounts'
    if (pathname.endsWith('/discounts')) return 'discounts'
    if (pathname.endsWith('/receipt-builder')) return 'receipt-builder'
    if (pathname.endsWith('/receipt-approvals')) return 'receipt-approvals'
    if (pathname.endsWith('/void-requests')) return 'void-requests'
    if (pathname.endsWith('/fee-naming')) return 'fee-naming'
    if (pathname.endsWith('/data-clearing')) return 'data-clearing'
    return 'dashboard'
  }, [location.pathname])

  const { user } = useAuth()
  const { can } = usePermissions()
  const roleSlug: string | undefined = user?.role?.slug
  // Whose letterhead the notice of account carries. A user posted to several schools
  // works out of their default one, the same institution the ledger's figures come from.
  const institutionId = useMemo(() => {
    const memberships: UserInstitution[] = user?.user_institutions ?? []
    return (memberships.find((membership) => membership.is_default) ?? memberships[0])?.institution
      ?.id
  }, [user])
  // The profile payload carries only the institution's id, title and theme, and the
  // letterhead needs its address too, so the full record is fetched once per session.
  const institutionQuery = useQuery({
    queryKey: ['institution', institutionId],
    queryFn: () => institutionService.getInstitution(institutionId!),
    enabled: Boolean(institutionId),
    staleTime: 5 * 60 * 1000,
  })
  const institution = institutionQuery.data?.data
  const { schoolLogoUrl } = useInstitutionLogo(institutionId)
  const isVoidApprover = can('finance', 'approve-void')
  // Finance reviews the queue but does not skip it: a void raised from the ledger
  // still becomes a pending request unless the role may void immediately.
  const voidsImmediately = can('finance', 'void-immediately')
  const canRequestVoid = can('finance', 'request-void') || isVoidApprover
  // Voiding a discount is its own ability — a role may be allowed to take back
  // a discount without touching posted payments, or the other way round.
  const canVoidDiscount = can('discounts', 'void')
  // The ledger's Action column carries both void buttons, so it is drawn for
  // either ability. Header, cell and empty-row colSpan all read this.
  const showLedgerActions = canRequestVoid || canVoidDiscount
  // Students may make their first plan selection in the portal; every later change
  // is staff-only, and the API rejects a student attempting one either way.
  const canManagePaymentPlan = roleSlug !== 'student'
  // Deleting a year's finance data is its own ability, deliberately outside
  // `finance.manage` — running the cashier does not carry the power to erase
  // what it recorded. The API refuses regardless of what this renders.
  const canClearFinanceData = can('finance', 'clear-data')
  const canNameFees = can('finance', 'name-fees')

  const currentYear = new Date().getFullYear()
  const defaultAcademicYear = `${currentYear}-${currentYear + 1}`

  const gradeLevelOptions = useMemo(() => {
    const options = [
      { value: 'Kinder 1', label: 'Kinder 1' },
      { value: 'Kinder 2', label: 'Kinder 2' },
    ]
    for (let grade = 1; grade <= 12; grade += 1) {
      options.push({ value: `Grade ${grade}`, label: `Grade ${grade}` })
    }
    return options
  }, [])

  const filterGradeOptions = useMemo(
    () => [{ value: '', label: 'All grades' }, ...gradeLevelOptions],
    [gradeLevelOptions]
  )

  const [feeForm, setFeeForm] = useState({
    name: '',
    description: '',
    is_active: true,
  })
  const [editingFee, setEditingFee] = useState<SchoolFee | null>(null)
  const [feeError, setFeeError] = useState<string | null>(null)

  const [defaultForm, setDefaultForm] = useState({
    school_fee_id: '',
    grade_level: '',
    academic_year: defaultAcademicYear,
    amount: '',
    apply_to_all: false,
  })
  const [editingDefault, setEditingDefault] = useState<SchoolFeeDefault | null>(null)
  const [defaultError, setDefaultError] = useState<string | null>(null)
  const [filters, setFilters] = useState({
    grade_level: '',
    academic_year: defaultAcademicYear,
  })

  const [studentSearchTerm, setStudentSearchTerm] = useState('')
  const [debouncedStudentSearch, setDebouncedStudentSearch] = useState('')
  const [selectedStudent, setSelectedStudent] = useState<Student | null>(null)
  const [cashierPaymentForm, setCashierPaymentForm] = useState({
    academic_year: defaultAcademicYear,
    payment_date: new Date().toISOString().split('T')[0],
    payment_method: '',
    or_number: '',
    reference_number: '',
    remarks: '',
  })
  // Per-fee amounts the cashier is paying toward, keyed by fee_id.
  const [cashierLineAmounts, setCashierLineAmounts] = useState<Record<string, string>>({})
  // Optional free-form payment not tied to a specific fee.
  const [cashierGeneralAmount, setCashierGeneralAmount] = useState('')
  const [cashierTendered, setCashierTendered] = useState('')
  const [cashierError, setCashierError] = useState<string | null>(null)
  // Field-keyed validation errors from the API — currently the two receipt identifiers,
  // each of which has to be unique within the school.
  const [cashierFieldErrors, setCashierFieldErrors] = useState<Record<string, string[]>>({})
  const [lastReceipt, setLastReceipt] = useState<PaymentTransaction | null>(null)
  /**
   * An approved receipt opened at the till from the panel above it.
   *
   * The submission is held rather than its transaction, because the details write is
   * addressed to the submission and a saved copy comes back the same way. Its amounts are
   * read-only: what the receipt collected was settled when it was approved, and moving
   * that afterwards is a void request, not an edit — only how the collection is described
   * can be corrected here.
   */
  const [tillReceipt, setTillReceipt] = useState<PaymentReceiptSubmission | null>(null)
  /** Whichever collection the print dialog is showing — one just taken, or one reopened. */
  const [receiptToPrint, setReceiptToPrint] = useState<PaymentTransaction | null>(null)

  const [ledgerSearchTerm, setLedgerSearchTerm] = useState('')
  const [debouncedLedgerSearch, setDebouncedLedgerSearch] = useState('')
  const [selectedLedgerStudent, setSelectedLedgerStudent] = useState<Student | null>(null)
  const [ledgerAcademicYear, setLedgerAcademicYear] = useState(defaultAcademicYear)
  const [ledgerViewMode, setLedgerViewMode] = useState<'entries' | 'schedule' | 'fees'>('entries')
  const [showLedgerDiscount, setShowLedgerDiscount] = useState(false)
  const [ledgerDiscountForm, setLedgerDiscountForm] = useState({
    default_discount_id: '',
    discount_type: 'fixed' as 'fixed' | 'percentage',
    value: '',
    description: '',
  })
  // Rows splitting the discount amount across fees; a single row means the full amount.
  const [ledgerDiscountAllocations, setLedgerDiscountAllocations] = useState<
    { school_fee_id: string; value: string }[]
  >([{ school_fee_id: '', value: '' }])
  const [ledgerDiscountError, setLedgerDiscountError] = useState<string | null>(null)
  const [showLedgerAdditionalFee, setShowLedgerAdditionalFee] = useState(false)
  const [ledgerAdditionalFeeForm, setLedgerAdditionalFeeForm] = useState({
    student_fee_id: '',
    name: '',
    description: '',
    // Cash unless the fee is meant to be amortized — picking a saved fee overrides it.
    billing_type: 'cash' as FeeBillingType,
    amount: '',
  })
  const [ledgerAdditionalFeeError, setLedgerAdditionalFeeError] = useState<string | null>(null)
  const [showLedgerPlanPicker, setShowLedgerPlanPicker] = useState(false)
  // The notice of account is printed for a chosen scope, so the button opens the picker
  // rather than downloading the whole academic year outright.
  const [showNoaOptions, setShowNoaOptions] = useState(false)
  const [showBillingStatement, setShowBillingStatement] = useState(false)

  const createLedgerDiscountMutation = useMutation({
    mutationFn: (payload: CreateStudentDiscountData) => studentDiscountService.createDiscount(payload),
    onSuccess: () => {
      setLedgerDiscountForm({
        default_discount_id: '',
        discount_type: 'fixed',
        value: '',
        description: '',
      })
      setLedgerDiscountAllocations([{ school_fee_id: '', value: '' }])
      setLedgerDiscountError(null)
      setShowLedgerDiscount(false)
      queryClient.invalidateQueries({ queryKey: ['student-ledger', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-noa', selectedLedgerStudent?.id] })
      toast.success('Discount applied.')
    },
    onError: (error: any) => {
      setLedgerDiscountError(error.response?.data?.message || 'Failed to save discount.')
    },
  })

  const ledgerDiscountAllocatedTotal = ledgerDiscountAllocations.reduce(
    (sum, allocation) => sum + (Number(allocation.value) || 0),
    0
  )
  const ledgerDiscountRemaining =
    Math.round(((Number(ledgerDiscountForm.value) || 0) - ledgerDiscountAllocatedTotal) * 100) / 100

  const handleLedgerDiscountSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    setLedgerDiscountError(null)
    if (!selectedLedgerStudent) return

    const value = Number(ledgerDiscountForm.value)
    if (!value || value <= 0) {
      setLedgerDiscountError('Discount value must be greater than zero.')
      return
    }
    if (ledgerDiscountForm.discount_type === 'percentage' && value > 100) {
      setLedgerDiscountError('Percentage discount cannot exceed 100%.')
      return
    }

    const isSplit =
      ledgerDiscountForm.discount_type === 'fixed' && ledgerDiscountAllocations.length > 1
    if (isSplit) {
      if (ledgerDiscountAllocations.some((allocation) => !(Number(allocation.value) > 0))) {
        setLedgerDiscountError('Each Apply To row needs an amount greater than zero.')
        return
      }
      if (ledgerDiscountRemaining !== 0) {
        setLedgerDiscountError(
          ledgerDiscountRemaining > 0
            ? `₱${ledgerDiscountRemaining.toFixed(2)} of the discount amount is still unallocated.`
            : `Allocated amounts exceed the discount amount by ₱${Math.abs(ledgerDiscountRemaining).toFixed(2)}.`
        )
        return
      }
    }

    createLedgerDiscountMutation.mutate({
      student_id: selectedLedgerStudent.id,
      academic_year: ledgerAcademicYear,
      discount_type: ledgerDiscountForm.discount_type,
      value,
      school_fee_id: isSplit ? undefined : ledgerDiscountAllocations[0]?.school_fee_id || undefined,
      description: ledgerDiscountForm.description || undefined,
      allocations: isSplit
        ? ledgerDiscountAllocations.map((allocation) => ({
            school_fee_id: allocation.school_fee_id || undefined,
            value: Number(allocation.value),
          }))
        : undefined,
    })
  }

  const ledgerAdditionalFeesQuery = useQuery({
    queryKey: ['student-additional-fees', selectedLedgerStudent?.id, ledgerAcademicYear],
    queryFn: () =>
      studentAdditionalFeeService.getFees({
        student_id: selectedLedgerStudent!.id,
        academic_year: ledgerAcademicYear,
        // Waived charges are listed too, so a late fee written off by mistake can be
        // restored — nothing else in the app can bring one back.
        with_waived: true,
      }),
    enabled: view === 'ledger' && Boolean(selectedLedgerStudent?.id && ledgerAcademicYear),
  })

  const createLedgerAdditionalFeeMutation = useMutation({
    mutationFn: (payload: CreateStudentAdditionalFeeData) =>
      studentAdditionalFeeService.createFee(payload),
    onSuccess: () => {
      setLedgerAdditionalFeeForm({
        student_fee_id: '',
        name: '',
        description: '',
        billing_type: 'cash',
        amount: '',
      })
      setLedgerAdditionalFeeError(null)
      setShowLedgerAdditionalFee(false)
      queryClient.invalidateQueries({ queryKey: ['student-additional-fees', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-noa', selectedLedgerStudent?.id] })
      toast.success('Additional fee added.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to add fee.'
      setLedgerAdditionalFeeError(message)
      toast.error(message)
    },
  })

  const deleteLedgerAdditionalFeeMutation = useMutation({
    mutationFn: ({ id, note }: { id: string; note?: string }) =>
      studentAdditionalFeeService.deleteFee(id, note),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['student-additional-fees', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-noa', selectedLedgerStudent?.id] })
      toast.success('Additional fee removed.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to remove fee.')
    },
  })

  const restoreLedgerAdditionalFeeMutation = useMutation({
    mutationFn: (id: string) => studentAdditionalFeeService.restoreFee(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['student-additional-fees', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-noa', selectedLedgerStudent?.id] })
      toast.success('Fee restored to the balance.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to restore fee.')
    },
  })

  // ---- Student payment plan (ledger) ----
  const ledgerActivePlansQuery = useQuery({
    queryKey: ['active-payment-plans'],
    queryFn: () => paymentPlanService.getPlans({ is_active: true }),
    enabled: view === 'ledger' && canManagePaymentPlan && Boolean(selectedLedgerStudent?.id),
  })

  const ledgerPlanHistoryQuery = useQuery({
    queryKey: ['payment-plan-changes', selectedLedgerStudent?.id, ledgerAcademicYear],
    queryFn: () =>
      paymentPlanService.getChangeHistory({
        student_id: selectedLedgerStudent!.id,
        academic_year: ledgerAcademicYear,
      }),
    enabled:
      view === 'ledger' &&
      canManagePaymentPlan &&
      Boolean(selectedLedgerStudent?.id && ledgerAcademicYear),
  })

  const setLedgerPaymentPlanMutation = useMutation({
    mutationFn: (payload: { payment_plan_id: string; note?: string }) =>
      studentFinanceService.setPaymentPlan(selectedLedgerStudent!.id, {
        academic_year: ledgerAcademicYear,
        payment_plan_id: payload.payment_plan_id,
        note: payload.note,
      }),
    onSuccess: () => {
      setShowLedgerPlanPicker(false)
      // The schedule every ledger view renders comes from this plan, and the
      // change itself has to show up in the history table below.
      queryClient.invalidateQueries({ queryKey: ['student-ledger', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['student-noa', selectedLedgerStudent?.id] })
      queryClient.invalidateQueries({ queryKey: ['payment-plan-changes', selectedLedgerStudent?.id] })
      toast.success('Payment plan updated.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to update payment plan.')
    },
  })

  // ---- Payment void workflow ----
  const [voidEntry, setVoidEntry] = useState<StudentLedgerEntry | null>(null)
  const [voidNote, setVoidNote] = useState('')
  const [voidStatusFilter, setVoidStatusFilter] = useState<PaymentVoidStatus>('pending')
  const [disapproveTarget, setDisapproveTarget] = useState<string | null>(null)
  const [disapproveNote, setDisapproveNote] = useState('')

  const voidRequestsQuery = useQuery({
    queryKey: ['payment-void-requests', voidStatusFilter],
    queryFn: () => paymentVoidService.list(voidStatusFilter),
    enabled: view === 'void-requests' && canRequestVoid,
  })

  const invalidateAfterVoid = () => {
    queryClient.invalidateQueries({ queryKey: ['payment-void-requests'] })
    queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
    queryClient.invalidateQueries({ queryKey: ['student-noa'] })
  }

  const createVoidMutation = useMutation({
    mutationFn: (payload: { receipt_number: string; request_note: string }) =>
      paymentVoidService.create(payload),
    onSuccess: (response) => {
      setVoidEntry(null)
      setVoidNote('')
      invalidateAfterVoid()
      toast.success(response.message || 'Void request submitted.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to submit void request.')
    },
  })

  const approveVoidMutation = useMutation({
    mutationFn: (id: string) => paymentVoidService.approve(id),
    onSuccess: () => {
      invalidateAfterVoid()
      toast.success('Void request approved.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to approve void request.')
    },
  })

  const disapproveVoidMutation = useMutation({
    mutationFn: (payload: { id: string; review_note: string }) =>
      paymentVoidService.disapprove(payload.id, payload.review_note),
    onSuccess: () => {
      setDisapproveTarget(null)
      setDisapproveNote('')
      invalidateAfterVoid()
      toast.success('Void request disapproved.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to disapprove void request.')
    },
  })

  const handleVoidSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!voidEntry?.receipt_number) {
      toast.error('This payment has no receipt number and cannot be voided.')
      return
    }
    if (!voidNote.trim()) {
      toast.error('A note is required to void a payment.')
      return
    }
    createVoidMutation.mutate({
      receipt_number: voidEntry.receipt_number,
      request_note: voidNote.trim(),
    })
  }

  // ---- Discount void workflow (direct void, no approval queue) ----
  const [voidDiscountEntry, setVoidDiscountEntry] = useState<StudentLedgerEntry | null>(null)
  const [voidDiscountNote, setVoidDiscountNote] = useState('')

  const voidDiscountMutation = useMutation({
    mutationFn: (payload: { id: string; void_note: string }) =>
      studentDiscountService.voidDiscount(payload.id, payload.void_note),
    onSuccess: () => {
      setVoidDiscountEntry(null)
      setVoidDiscountNote('')
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      toast.success('Discount voided.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to void discount.')
    },
  })

  // Grade-level discounts are shared across the grade, so voiding one from a
  // student's ledger only suppresses it for that student.
  const voidGradeDiscountMutation = useMutation({
    mutationFn: (payload: { id: string; student_id: string; void_note: string }) =>
      gradeLevelDiscountService.voidForStudent(payload.id, payload.student_id, payload.void_note),
    onSuccess: () => {
      setVoidDiscountEntry(null)
      setVoidDiscountNote('')
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      toast.success('Grade discount voided for this student.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to void discount.')
    },
  })

  const handleVoidDiscountSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!voidDiscountEntry?.discount_id) return
    if (!voidDiscountNote.trim()) {
      toast.error('A note is required to void a discount.')
      return
    }
    if (voidDiscountEntry.discount_scope === 'grade_level') {
      if (!selectedLedgerStudent?.id) {
        toast.error('No student selected.')
        return
      }
      voidGradeDiscountMutation.mutate({
        id: voidDiscountEntry.discount_id,
        student_id: selectedLedgerStudent.id,
        void_note: voidDiscountNote.trim(),
      })
      return
    }
    voidDiscountMutation.mutate({
      id: voidDiscountEntry.discount_id,
      void_note: voidDiscountNote.trim(),
    })
  }

  const handleLedgerAdditionalFeeSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    setLedgerAdditionalFeeError(null)
    if (!selectedLedgerStudent) return

    if (!ledgerAdditionalFeeForm.name.trim()) {
      setLedgerAdditionalFeeError('Fee name is required.')
      return
    }
    const amount = Number(ledgerAdditionalFeeForm.amount)
    if (!amount || amount <= 0) {
      setLedgerAdditionalFeeError('Amount must be greater than zero.')
      return
    }

    createLedgerAdditionalFeeMutation.mutate({
      student_id: selectedLedgerStudent.id,
      student_fee_id: ledgerAdditionalFeeForm.student_fee_id || undefined,
      academic_year: ledgerAcademicYear,
      name: ledgerAdditionalFeeForm.name,
      description: ledgerAdditionalFeeForm.description || undefined,
      billing_type: ledgerAdditionalFeeForm.billing_type,
      amount,
    })
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedStudentSearch(studentSearchTerm), 300)
    return () => clearTimeout(timer)
  }, [studentSearchTerm])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedLedgerSearch(ledgerSearchTerm), 300)
    return () => clearTimeout(timer)
  }, [ledgerSearchTerm])

  const academicYearOptions = useMemo(() => {
    const years = []
    for (let offset = 0; offset < 6; offset += 1) {
      const start = currentYear - offset
      const yearLabel = `${start}-${start + 1}`
      years.push({ value: yearLabel, label: yearLabel })
    }
    return years
  }, [currentYear])

  const feesQuery = useQuery({
    queryKey: ['school-fees'],
    queryFn: () => schoolFeeService.getSchoolFees(),
  })

  const defaultDiscountsQuery = useQuery({
    queryKey: ['default-discounts', 'active'],
    queryFn: () => defaultDiscountService.getDefaultDiscounts({ is_active: true }),
    enabled: view === 'ledger',
  })
  const defaultDiscountOptions = defaultDiscountsQuery.data?.data || []

  const handleSelectDefaultDiscount = (id: string) => {
    if (!id) {
      setLedgerDiscountForm((prev) => ({
        ...prev,
        default_discount_id: '',
      }))
      return
    }
    const preset = defaultDiscountOptions.find((discount: DefaultDiscount) => discount.id === id)
    if (!preset) return
    setLedgerDiscountForm((prev) => ({
      ...prev,
      default_discount_id: id,
      discount_type: preset.discount_type,
      value: preset.value.toString(),
      description: preset.description || preset.name,
    }))
    setLedgerDiscountAllocations((prev) => [
      { school_fee_id: prev[0]?.school_fee_id ?? '', value: preset.value.toString() },
    ])
  }

  const ledgerStudentFeesQuery = useQuery({
    queryKey: ['student-fees', 'active'],
    queryFn: () => studentFeeService.getStudentFees({ is_active: true }),
    enabled: view === 'ledger',
  })
  const studentFeeOptions: StudentFee[] = ledgerStudentFeesQuery.data?.data || []

  const studentFeeAutocompleteOptions = useMemo(
    () =>
      studentFeeOptions.map((fee: StudentFee) => ({
        id: fee.id,
        label: fee.name,
        description: `₱${Number(fee.amount).toLocaleString('en-PH', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} · ${BILLING_TYPE_LABELS[fee.billing_type ?? 'cash']}${
          fee.description ? ` — ${fee.description}` : ''
        }`,
      })),
    [studentFeeOptions]
  )

  const selectedStudentFeeOption = useMemo(
    () =>
      studentFeeAutocompleteOptions.find(
        (option) => option.id === ledgerAdditionalFeeForm.student_fee_id
      ) ?? null,
    [studentFeeAutocompleteOptions, ledgerAdditionalFeeForm.student_fee_id]
  )

  // Picking a saved student fee fills the form; the cashier can still edit the fields.
  const handleSelectStudentFee = (id: string) => {
    if (!id) {
      setLedgerAdditionalFeeForm((prev) => ({ ...prev, student_fee_id: '' }))
      return
    }
    const preset = studentFeeOptions.find((fee: StudentFee) => fee.id === id)
    if (!preset) return
    setLedgerAdditionalFeeForm({
      student_fee_id: preset.id,
      name: preset.name,
      description: preset.description || '',
      // The saved fee decides the basis, but the cashier can still override it below.
      billing_type: preset.billing_type ?? 'cash',
      amount: Number(preset.amount).toString(),
    })
  }

  const defaultsQuery = useQuery({
    queryKey: ['school-fee-defaults', filters],
    queryFn: () =>
      schoolFeeDefaultService.getDefaults({
        academic_year: filters.academic_year || undefined,
        grade_level: filters.grade_level || undefined,
      }),
    enabled: view === 'default-amounts',
  })

  const studentSearchQuery = useQuery({
    queryKey: ['students-cashier-search', debouncedStudentSearch],
    queryFn: () =>
      studentService.searchStudentsForAssignment({
        search: debouncedStudentSearch,
        per_page: 20,
      }),
    enabled: view === 'cashiering' && debouncedStudentSearch.length >= 2,
  })

  const ledgerStudentSearchQuery = useQuery({
    queryKey: ['students-ledger-search', debouncedLedgerSearch],
    queryFn: () =>
      studentService.searchStudentsForAssignment({
        search: debouncedLedgerSearch,
        per_page: 20,
      }),
    enabled: view === 'ledger' && debouncedLedgerSearch.length >= 2,
  })

  const ledgerQuery = useQuery({
    queryKey: ['student-ledger', selectedLedgerStudent?.id, ledgerAcademicYear],
    queryFn: () =>
      studentFinanceService.getLedger(selectedLedgerStudent!.id, ledgerAcademicYear),
    enabled: view === 'ledger' && Boolean(selectedLedgerStudent?.id),
  })

  const ledgerNoaQuery = useQuery({
    queryKey: ['student-noa', selectedLedgerStudent?.id, ledgerAcademicYear],
    queryFn: () => studentFinanceService.getNoticeOfAccount(selectedLedgerStudent!.id, ledgerAcademicYear),
    enabled: view === 'ledger' && Boolean(selectedLedgerStudent?.id && ledgerAcademicYear),
  })

  const cashierLedgerQuery = useQuery({
    queryKey: ['cashier-ledger', selectedStudent?.id, cashierPaymentForm.academic_year],
    queryFn: () =>
      studentFinanceService.getLedger(selectedStudent!.id, cashierPaymentForm.academic_year),
    enabled:
      view === 'cashiering' &&
      Boolean(selectedStudent?.id) &&
      Boolean(cashierPaymentForm.academic_year),
  })

  const createTransactionMutation = useMutation({
    mutationFn: (payload: CreatePaymentTransactionData) =>
      studentPaymentService.createTransaction(payload),
    onSuccess: (response) => {
      setLastReceipt(response.data)
      setReceiptToPrint(response.data)
      setCashierLineAmounts({})
      setCashierGeneralAmount('')
      setCashierTendered('')
      setCashierPaymentForm((prev) => ({
        ...prev,
        or_number: '',
        reference_number: '',
        remarks: '',
      }))
      setCashierError(null)
      setCashierFieldErrors({})
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['cashier-ledger'] })
      toast.success(`Payment recorded. Receipt: ${response.data.receipt_number}`)
      // An OR number may cover several postings, so a reused one is recorded and
      // reported rather than refused. Said after the success toast and left up longer:
      // the cashier is being asked to check a receipt that already exists, not to fix
      // this one.
      Object.values(response.warnings ?? {}).forEach((messages) => {
        messages.forEach((message) => toast(message, { icon: '⚠️', duration: 8000 }))
      })
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to record payment.'
      setCashierError(message)
      // Validation errors come back keyed by field, so the cashier's own input is what
      // lights up rather than only a toast they have to trace back.
      setCashierFieldErrors(error.response?.data?.errors ?? {})
      toast.error(message)
    },
  })

  const updateReceiptDetailsMutation = useMutation({
    mutationFn: (payload: { id: string; data: UpdateReceiptPaymentDetailsData }) =>
      paymentReceiptService.updatePaymentDetails(payload.id, payload.data),
    onSuccess: (response) => {
      // The receipt stays open so the correction is visible on it and it can be reprinted
      // straight away, which is usually why the OR number was being written in.
      setTillReceipt(response.data)
      setCashierError(null)
      setCashierFieldErrors({})
      queryClient.invalidateQueries({ queryKey: ['payment-receipt-submissions'] })
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['cashier-ledger'] })
      toast.success(response.message || 'Receipt details updated.')
      Object.values(response.warnings ?? {}).forEach((messages) => {
        messages.forEach((message) => toast(message, { icon: '⚠️', duration: 8000 }))
      })
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to update the receipt.'
      setCashierError(message)
      setCashierFieldErrors(error.response?.data?.errors ?? {})
      toast.error(message)
    },
  })

  const createFeeMutation = useMutation({
    mutationFn: () => schoolFeeService.createSchoolFee(feeForm),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fees'] })
      setFeeForm({ name: '', description: '', is_active: true })
      setFeeError(null)
      toast.success('School fee saved.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to save school fee.'
      setFeeError(message)
      toast.error(message)
    },
  })

  const updateFeeMutation = useMutation({
    mutationFn: (payload: { id: string; data: typeof feeForm }) =>
      schoolFeeService.updateSchoolFee(payload.id, payload.data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fees'] })
      setEditingFee(null)
      setFeeForm({ name: '', description: '', is_active: true })
      setFeeError(null)
      toast.success('School fee updated.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to update school fee.'
      setFeeError(message)
      toast.error(message)
    },
  })

  const deleteFeeMutation = useMutation({
    mutationFn: (id: string) => schoolFeeService.deleteSchoolFee(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fees'] })
      toast.success('School fee deleted.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to delete school fee.'
      toast.error(message)
    },
  })

  const upsertDefaultMutation = useMutation({
    mutationFn: () =>
      schoolFeeDefaultService.upsertDefault({
        school_fee_id: defaultForm.school_fee_id,
        grade_level: defaultForm.grade_level,
        academic_year: defaultForm.academic_year,
        amount: Number(defaultForm.amount),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fee-defaults'] })
      // Fee defaults drive charges, so refresh anything that totals them.
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      setDefaultForm({
        school_fee_id: '',
        grade_level: defaultForm.grade_level,
        academic_year: defaultForm.academic_year,
        amount: '',
        apply_to_all: false,
      })
      setDefaultError(null)
      toast.success('Default amount saved.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to save default amount.'
      setDefaultError(message)
      toast.error(message)
    },
  })

  const applyAllDefaultMutation = useMutation({
    mutationFn: () =>
      schoolFeeDefaultService.applyToAll({
        school_fee_id: defaultForm.school_fee_id,
        academic_year: defaultForm.academic_year,
        amount: Number(defaultForm.amount),
        grade_levels: gradeLevelOptions.map((option) => option.value),
      }),
    onSuccess: (response) => {
      queryClient.invalidateQueries({ queryKey: ['school-fee-defaults'] })
      // Fee defaults drive charges, so refresh anything that totals them.
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      setDefaultForm({
        school_fee_id: '',
        grade_level: defaultForm.grade_level,
        academic_year: defaultForm.academic_year,
        amount: '',
        apply_to_all: false,
      })
      setDefaultError(null)
      const saved = response.data?.saved ?? gradeLevelOptions.length
      toast.success(`Default amount applied to ${saved} grade levels.`)
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to apply default amount to all grade levels.'
      setDefaultError(message)
      toast.error(message)
    },
  })

  const updateDefaultMutation = useMutation({
    mutationFn: (payload: { id: string; amount: string }) =>
      schoolFeeDefaultService.updateDefault(payload.id, { amount: Number(payload.amount) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fee-defaults'] })
      // Fee defaults drive charges, so refresh anything that totals them.
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      setEditingDefault(null)
      setDefaultForm({
        school_fee_id: '',
        grade_level: filters.grade_level,
        academic_year: filters.academic_year,
        amount: '',
        apply_to_all: false,
      })
      setDefaultError(null)
      toast.success('Default amount updated.')
    },
    onError: (error: any) => {
      const message = error.response?.data?.message || 'Failed to update default amount.'
      setDefaultError(message)
      toast.error(message)
    },
  })

  const deleteDefaultMutation = useMutation({
    mutationFn: (id: string) => schoolFeeDefaultService.deleteDefault(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['school-fee-defaults'] })
      // Fee defaults drive charges, so refresh anything that totals them.
      queryClient.invalidateQueries({ queryKey: ['finance-dashboard'] })
      queryClient.invalidateQueries({ queryKey: ['student-ledger'] })
      queryClient.invalidateQueries({ queryKey: ['student-noa'] })
      toast.success('Default amount removed.')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to remove default amount.')
    },
  })

  const fees = feesQuery.data?.data || []
  const defaults = defaultsQuery.data?.data || []

  useEffect(() => {
    if (!editingDefault) {
      setDefaultForm(prev => ({
        ...prev,
        grade_level: filters.grade_level,
        academic_year: filters.academic_year,
      }))
    }
  }, [editingDefault, filters.academic_year, filters.grade_level])

  const handleFeeSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!feeForm.name.trim()) {
      setFeeError('Fee name is required.')
      return
    }

    if (editingFee) {
      updateFeeMutation.mutate({ id: editingFee.id, data: feeForm })
    } else {
      createFeeMutation.mutate()
    }
  }

  const formatCurrency = (amount?: number | string | null) => {
    const value = Number(amount ?? 0)
    return new Intl.NumberFormat('en-PH', {
      style: 'currency',
      currency: 'PHP',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value)
  }

  // Date-only rendering for audit stamps (when a charge was waived, etc.).
  const formatDate = (value?: string | null) => {
    if (!value) return ''
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime())
      ? String(value)
      : parsed.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })
  }

  const isSavingDefault = upsertDefaultMutation.isPending || updateDefaultMutation.isPending || applyAllDefaultMutation.isPending

  const handleDefaultSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!defaultForm.school_fee_id) {
      setDefaultError('Please select a fee.')
      return
    }
    if (!defaultForm.apply_to_all && !defaultForm.grade_level.trim()) {
      setDefaultError('Grade level is required.')
      return
    }
    if (!defaultForm.academic_year.trim()) {
      setDefaultError('Academic year is required.')
      return
    }
    if (!defaultForm.amount || Number(defaultForm.amount) < 0) {
      setDefaultError('Amount must be zero or more.')
      return
    }

    if (editingDefault) {
      updateDefaultMutation.mutate({ id: editingDefault.id, amount: defaultForm.amount })
    } else if (defaultForm.apply_to_all) {
      applyAllDefaultMutation.mutate()
    } else {
      upsertDefaultMutation.mutate()
    }
  }

  const handleEditFee = (fee: SchoolFee) => {
    setEditingFee(fee)
    setFeeForm({
      name: fee.name,
      description: fee.description || '',
      is_active: fee.is_active,
    })
    setFeeError(null)
  }

  const handleDeleteFee = (fee: SchoolFee) => {
    if (window.confirm(`Delete "${fee.name}"? This will also remove its defaults.`)) {
      deleteFeeMutation.mutate(fee.id)
    }
  }

  const handleEditDefault = (feeDefault: SchoolFeeDefault) => {
    setEditingDefault(feeDefault)
    setDefaultForm({
      school_fee_id: feeDefault.school_fee_id,
      grade_level: feeDefault.grade_level,
      academic_year: feeDefault.academic_year,
      amount: feeDefault.amount.toString(),
      apply_to_all: false,
    })
    setDefaultError(null)
  }

  const handleDeleteDefault = (feeDefault: SchoolFeeDefault) => {
    if (window.confirm('Delete this default amount?')) {
      deleteDefaultMutation.mutate(feeDefault.id)
    }
  }

  const getStudentFullName = (s: Student) =>
    [s.first_name, s.middle_name, s.last_name, s.ext_name].filter(Boolean).join(' ')

  /**
   * `/finance/ledger?student=<id>&academic_year=<year>` opens the ledger on that student —
   * how Receipt Approvals sends a reviewer from a name to the account behind it. The
   * parameters are consumed and stripped once the student is picked, so clearing the
   * selection or searching for someone else is not undone by the address bar.
   */
  const linkedLedgerStudentId = view === 'ledger' ? searchParams.get('student') : null
  const linkedLedgerYear = searchParams.get('academic_year')
  useEffect(() => {
    if (!linkedLedgerStudentId) return
    let cancelled = false
    const consumeParams = () =>
      setSearchParams(
        (params) => {
          params.delete('student')
          params.delete('academic_year')
          return params
        },
        { replace: true }
      )
    studentService
      .getStudent(linkedLedgerStudentId)
      .then((response) => {
        if (cancelled) return
        const student = response.data
        setSelectedLedgerStudent(student)
        setLedgerSearchTerm(getStudentFullName(student))
        setDebouncedLedgerSearch('')
        if (linkedLedgerYear && academicYearOptions.some((o) => o.value === linkedLedgerYear)) {
          setLedgerAcademicYear(linkedLedgerYear)
        }
        consumeParams()
      })
      .catch(() => {
        if (cancelled) return
        toast.error('Could not open that student\'s ledger.')
        consumeParams()
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedLedgerStudentId])

  const cashierFeeBreakdown = cashierLedgerQuery.data?.data?.fee_breakdown ?? []
  const cashierGradeLevel = cashierLedgerQuery.data?.data?.grade_level
  const cashierSection = cashierLedgerQuery.data?.data?.section

  /**
   * Where a lump sum typed into the General / Other field goes.
   *
   * Spread across the fees that still owe, in whole pesos, on top of whatever the cashier
   * typed against them by hand — so the collection posts and prints with fee names on it
   * and nothing goes on the books as an anonymous "General / Other" line. See
   * `generalPaymentSplit.ts` for the two rules and why.
   */
  const cashierGeneralPlan = useMemo(
    () =>
      planGeneralSplit(cashierFeeBreakdown, Number(cashierGeneralAmount) || 0, cashierLineAmounts),
    [cashierFeeBreakdown, cashierGeneralAmount, cashierLineAmounts]
  )

  // Build the list of fee lines the cashier has entered an amount for.
  const cashierLineItems = useMemo(() => {
    const items: {
      school_fee_id: string | null
      additional_fee_id: string | null
      fee_name: string
      amount: number
    }[] = []
    for (const fee of cashierFeeBreakdown) {
      const raw = cashierLineAmounts[fee.fee_id]
      const amount = Number(raw)
      if (raw && amount > 0) {
        // Additional fees (ad-hoc charges and late fees) are not school_fees rows, so
        // they are allocated through additional_fee_id instead.
        items.push({
          school_fee_id: fee.is_additional ? null : fee.fee_id,
          additional_fee_id: fee.is_additional ? fee.fee_id : null,
          fee_name: fee.fee_name,
          amount,
        })
      }
    }
    // A fee's share of the lump sum joins the amount typed against it rather than
    // becoming a second line for the same fee: one receipt line per fee is what the
    // school reconciles, and two lines naming Tuition read as two collections.
    for (const share of cashierGeneralPlan.shares) {
      const existing = items.find((item) =>
        share.is_additional
          ? item.additional_fee_id === share.fee_id
          : item.school_fee_id === share.fee_id
      )
      if (existing) {
        existing.amount = Math.round((existing.amount + share.amount) * 100) / 100
        continue
      }
      items.push({
        school_fee_id: share.is_additional ? null : share.fee_id,
        additional_fee_id: share.is_additional ? share.fee_id : null,
        fee_name: share.fee_name,
        amount: share.amount,
      })
    }
    // Only when there is no fee to name it to — nothing charged for the year yet, or the
    // ledger did not load — does the money still post unnamed, exactly as it used to.
    if (cashierGeneralPlan.unassigned > 0) {
      items.push({
        school_fee_id: null,
        additional_fee_id: null,
        fee_name: 'General / Other',
        amount: cashierGeneralPlan.unassigned,
      })
    }
    return items
  }, [cashierFeeBreakdown, cashierLineAmounts, cashierGeneralPlan])

  const cashierTotal = useMemo(
    () => cashierLineItems.reduce((sum, item) => sum + item.amount, 0),
    [cashierLineItems]
  )

  const tillTransaction = tillReceipt?.payment_transaction ?? null
  // The till is either taking a new payment or correcting one already posted; almost every
  // control in it reads differently depending on which.
  const editingPostedReceipt = Boolean(tillTransaction)
  const tillReceiptLines = tillTransaction?.items ?? []
  const summaryItemCount = editingPostedReceipt ? tillReceiptLines.length : cashierLineItems.length
  const summaryTotal = editingPostedReceipt
    ? Number(tillTransaction?.total_amount ?? 0)
    : cashierTotal
  const cashierBusy =
    createTransactionMutation.isPending || updateReceiptDetailsMutation.isPending

  const hasCashierFieldError = Object.values(cashierFieldErrors).some((messages) => messages?.length)

  const cashierTenderedValue = Number(cashierTendered) || 0
  // Measured against the open receipt's own total when there is one: the cart is empty
  // then, and change counted against nothing would read as the whole tender coming back.
  const cashierChangeDue = cashierTendered ? Math.max(cashierTenderedValue - summaryTotal, 0) : 0

  /** Puts the till back to taking a new payment. */
  const closeTillReceipt = () => {
    setTillReceipt(null)
    setCashierLineAmounts({})
    setCashierGeneralAmount('')
    setCashierTendered('')
    setCashierError(null)
    setCashierFieldErrors({})
    setCashierPaymentForm((prev) => ({
      ...prev,
      payment_date: new Date().toISOString().split('T')[0],
      payment_method: '',
      or_number: '',
      reference_number: '',
      remarks: '',
    }))
  }

  /**
   * Loads an approved receipt from the panel above into the till, so the collection it
   * posted can be corrected or printed without leaving the screen.
   *
   * The lines come off the transaction rather than off the student's outstanding
   * balances: they are what was actually collected, and a fee since settled — or one paid
   * as General / Other, which is how an approval posts by default — has no balance row
   * left to read the amount back from.
   */
  const openReceiptAtTill = (submission: PaymentReceiptSubmission) => {
    const transaction = submission.payment_transaction
    if (!transaction) {
      toast.error('This approval was posted without a transaction, so there is nothing to open.')
      return
    }
    setTillReceipt(submission)
    setCashierError(null)
    setCashierFieldErrors({})
    setCashierLineAmounts({})
    setCashierGeneralAmount('')
    setCashierTendered(
      transaction.amount_tendered != null ? String(transaction.amount_tendered) : ''
    )
    setCashierPaymentForm({
      academic_year: submission.academic_year || transaction.academic_year,
      payment_date: (transaction.payment_date || '').slice(0, 10),
      payment_method: transaction.payment_method ?? '',
      or_number: transaction.or_number ?? '',
      reference_number: transaction.reference_number ?? '',
      remarks: transaction.remarks ?? '',
    })
  }

  const handleCashierTransactionSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    setCashierError(null)
    setCashierFieldErrors({})

    // An open receipt writes only how its collection is described. The amounts were
    // settled at approval and the API refuses to move them from here either.
    if (tillReceipt && tillTransaction) {
      updateReceiptDetailsMutation.mutate({
        id: tillReceipt.id,
        // Sent verbatim, empty string included: a field the cashier cleared has to reach
        // the API as "" to read as "clear this" rather than "leave it as posted".
        data: {
          payment_method: cashierPaymentForm.payment_method,
          payment_date: cashierPaymentForm.payment_date || undefined,
          or_number: cashierPaymentForm.or_number,
          reference_number: cashierPaymentForm.reference_number,
          remarks: cashierPaymentForm.remarks,
        },
      })
      return
    }

    if (!selectedStudent) {
      setCashierError('Please select a student.')
      toast.error('Please select a student.')
      return
    }
    if (cashierLineItems.length === 0) {
      setCashierError('Enter an amount for at least one fee.')
      toast.error('Enter an amount for at least one fee.')
      return
    }
    if (cashierTendered && cashierTenderedValue < cashierTotal) {
      setCashierError('Amount tendered is less than the total to pay.')
      toast.error('Amount tendered is less than the total to pay.')
      return
    }

    // Soft warning for paying more than a fee's outstanding balance.
    const overpaid = cashierFeeBreakdown.find((fee) => {
      const amount = Number(cashierLineAmounts[fee.fee_id])
      return amount > 0 && fee.outstanding > 0 && amount > fee.outstanding + 0.001
    })
    if (overpaid) {
      toast(`Note: payment for ${overpaid.fee_name} exceeds its balance (advance payment).`, {
        icon: '⚠️',
      })
    }

    // The lump sum can do the same on its own: more came in than the fees still owe, so
    // the remainder sits on one of them as an advance instead of as unnamed money.
    const advanced = cashierGeneralPlan.shares.find((share) => share.advance > 0)
    if (advanced) {
      toast(
        `Note: ${formatCurrency(advanced.advance)} of the general payment is an advance on ${advanced.fee_name} — more was paid than the fees still owe.`,
        { icon: '⚠️', duration: 6000 }
      )
    }

    const payload: CreatePaymentTransactionData = {
      student_id: selectedStudent.id,
      academic_year: cashierPaymentForm.academic_year,
      payment_date: cashierPaymentForm.payment_date || new Date().toISOString().split('T')[0],
      payment_method: cashierPaymentForm.payment_method || undefined,
      or_number: cashierPaymentForm.or_number || undefined,
      reference_number: cashierPaymentForm.reference_number || undefined,
      remarks: cashierPaymentForm.remarks || undefined,
      amount_tendered: cashierTendered ? cashierTenderedValue : undefined,
      items: cashierLineItems.map((item) => ({
        school_fee_id: item.school_fee_id,
        additional_fee_id: item.additional_fee_id,
        amount: item.amount,
      })),
    }
    createTransactionMutation.mutate(payload)
  }

  const resetDefaultForm = () => {
    setEditingDefault(null)
    setDefaultForm({
      school_fee_id: '',
      grade_level: filters.grade_level,
      academic_year: filters.academic_year,
      amount: '',
      apply_to_all: false,
    })
  }

  const isSavingFee = createFeeMutation.isPending || updateFeeMutation.isPending

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="space-y-8"
    >
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Finance</h1>
        <p className="text-gray-600 mt-1">{VIEW_SUBTITLES[view]}</p>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <nav aria-label="Finance sections" className="flex flex-wrap gap-1 p-2">
          {PRIMARY_NAV.filter((item) => !item.requiresVoidAccess || canRequestVoid).map((item) => {
            const isActive = item.views.includes(view)
            const Icon = item.icon
            return (
              <NavLink
                key={item.label}
                to={item.to}
                end={item.end}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors ${
                  isActive ? 'bg-primary-600 text-white' : 'text-gray-700 hover:bg-gray-50'
                }`}
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                {item.label}
              </NavLink>
            )
          })}
        </nav>
        {SETUP_VIEWS.includes(view) && (
          <nav
            aria-label="Finance setup"
            className="flex flex-wrap gap-1 border-t border-gray-100 bg-gray-50 rounded-b-xl px-2 py-2"
          >
            {SETUP_NAV.filter(
              (item) =>
                (!item.requiresClearData || canClearFinanceData) &&
                (!item.requiresNameFees || canNameFees)
            ).map((item) => {
              const isActive = view === item.view
              return (
                <NavLink
                  key={item.view}
                  to={item.to}
                  aria-current={isActive ? 'page' : undefined}
                  className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${
                    isActive
                      ? 'bg-white text-primary-700 border border-gray-200 shadow-sm'
                      : 'text-gray-600 hover:text-gray-900 hover:bg-white/70'
                  }`}
                >
                  {item.label}
                </NavLink>
              )
            })}
          </nav>
        )}
      </div>

      {view === 'dashboard' && (
        <DashboardStudentsView
          academicYearOptions={academicYearOptions}
          defaultAcademicYear={defaultAcademicYear}
          institutionName={institution?.title}
          institutionAddress={institution?.address}
          logoUrl={schoolLogoUrl}
          defaultPreparedBy={user ? `${user.first_name} ${user.last_name}`.trim() : undefined}
        />
      )}

      {view === 'school-fees' && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm">
          <h2 className="text-xl font-semibold text-gray-900 mb-4">School Fees</h2>
          <form className="space-y-4" onSubmit={handleFeeSubmit}>
            <Input
              label="Fee Name"
              value={feeForm.name}
              onChange={(event) => setFeeForm(prev => ({ ...prev, name: event.target.value }))}
              placeholder="e.g. Tuition Fee"
              disabled={isSavingFee}
            />
            <Input
              label="Description"
              value={feeForm.description}
              onChange={(event) => setFeeForm(prev => ({ ...prev, description: event.target.value }))}
              placeholder="Optional notes"
              disabled={isSavingFee}
            />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Status</label>
              <Select
                value={feeForm.is_active ? 'active' : 'inactive'}
                onChange={(event) =>
                  setFeeForm(prev => ({ ...prev, is_active: event.target.value === 'active' }))
                }
                options={[
                  { value: 'active', label: 'Active' },
                  { value: 'inactive', label: 'Inactive' },
                ]}
                className="w-full"
                disabled={isSavingFee}
              />
            </div>
            {feeError && <p className="text-sm text-red-600">{feeError}</p>}
            <div className="flex flex-wrap gap-3">
              <Button type="submit" loading={isSavingFee} className="bg-primary-600 hover:bg-primary-700 text-white">
                {editingFee ? (isSavingFee ? 'Updating Fee...' : 'Update Fee') : (isSavingFee ? 'Adding Fee...' : 'Add Fee')}
              </Button>
              {editingFee && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={isSavingFee}
                  onClick={() => {
                    setEditingFee(null)
                    setFeeForm({ name: '', description: '', is_active: true })
                    setFeeError(null)
                  }}
                >
                  Cancel
                </Button>
              )}
            </div>
          </form>

          <div className="mt-6">
            <h3 className="text-lg font-medium text-gray-900 mb-3">Existing Fees</h3>
            {feesQuery.isLoading ? (
              <p className="text-gray-500">Loading fees...</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Name</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200">
                    {fees.map((fee) => (
                      <tr key={fee.id}>
                        <td className="px-4 py-3">
                          <div className="font-medium text-gray-900">{fee.name}</div>
                          {fee.description && (
                            <div className="text-sm text-gray-500">{fee.description}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-600">
                          {fee.is_active ? 'Active' : 'Inactive'}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleEditFee(fee)}
                            >
                              <PencilSquareIcon className="w-4 h-4" />
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDeleteFee(fee)}
                              className="text-red-600 border-red-200 hover:bg-red-50"
                            >
                              <TrashIcon className="w-4 h-4" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!fees.length && (
                      <tr>
                        <td colSpan={3} className="px-4 py-6 text-center text-gray-500">
                          No fees added yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'default-amounts' && (
        <div className="space-y-6">
          <div>
            <h2 className="text-xl font-semibold text-gray-900">School Fees Amounts</h2>
            <p className="text-sm text-gray-500 mt-1">
              Set default fee amounts per grade level and academic year. These are used when assigning fees to students.
            </p>
          </div>

          {/* Add / Edit form */}
          <div className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
            <h3 className="text-base font-semibold text-gray-900 mb-4">
              {editingDefault ? 'Edit default amount' : 'Set default amount'}
            </h3>
            <form className="space-y-4" onSubmit={handleDefaultSubmit}>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Fee</label>
                  <Select
                    value={defaultForm.school_fee_id}
                    onChange={(e) => setDefaultForm(prev => ({ ...prev, school_fee_id: e.target.value }))}
                    options={fees.map((fee) => ({ value: fee.id, label: fee.name }))}
                    placeholder="Select fee"
                    className="w-full"
                    disabled={Boolean(editingDefault) || isSavingDefault}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Grade level</label>
                  <Select
                    value={defaultForm.grade_level}
                    onChange={(e) => setDefaultForm(prev => ({ ...prev, grade_level: e.target.value }))}
                    options={gradeLevelOptions}
                    placeholder="Select grade"
                    className="w-full"
                    disabled={Boolean(editingDefault) || isSavingDefault || defaultForm.apply_to_all}
                  />
                  {!editingDefault && (
                    <label className="mt-2 flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                        checked={defaultForm.apply_to_all}
                        onChange={(e) => setDefaultForm(prev => ({ ...prev, apply_to_all: e.target.checked }))}
                        disabled={isSavingDefault}
                      />
                      Apply to all grade levels
                    </label>
                  )}
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Academic year</label>
                  <Select
                    value={defaultForm.academic_year}
                    onChange={(e) => setDefaultForm(prev => ({ ...prev, academic_year: e.target.value }))}
                    options={academicYearOptions}
                    className="w-full"
                    disabled={Boolean(editingDefault) || isSavingDefault}
                  />
                </div>
                <div className="[&_input]:!py-[calc(--spacing(2.5)-1px)] [&_input]:!text-base/6 sm:[&_input]:!py-[calc(--spacing(1.5)-1px)] sm:[&_input]:!text-sm/6">
                  <Input
                    label="Amount (PHP)"
                    type="number"
                    min="0"
                    step="0.01"
                    value={defaultForm.amount}
                    onChange={(e) => setDefaultForm(prev => ({ ...prev, amount: e.target.value }))}
                    placeholder="0.00"
                    disabled={isSavingDefault}
                  />
                </div>
              </div>
              {defaultError && (
                <p className="text-sm text-red-600" role="alert">
                  {defaultError}
                </p>
              )}
              <div className="flex flex-wrap gap-3">
                <Button
                  type="submit"
                  loading={isSavingDefault}
                  className="bg-primary-600 hover:bg-primary-700 text-white"
                >
                  {editingDefault
                    ? isSavingDefault
                      ? 'Updating…'
                      : 'Update amount'
                    : isSavingDefault
                      ? 'Saving…'
                      : defaultForm.apply_to_all
                        ? 'Apply to all grade levels'
                        : 'Save default'}
                </Button>
                {editingDefault && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isSavingDefault}
                    onClick={resetDefaultForm}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </form>
          </div>

          {/* Table */}
          <div className="rounded-xl border border-gray-200 bg-white shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50">
              <h3 className="text-base font-semibold text-gray-900">Default amounts list</h3>
            </div>
            {/* Filters */}
            <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Filters</p>
              <div className="flex flex-wrap items-end gap-4">
                <div className="min-w-[140px]">
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">
                    Grade level
                  </label>
                  <Select
                    value={filters.grade_level}
                    onChange={(e) => setFilters(prev => ({ ...prev, grade_level: e.target.value }))}
                    options={filterGradeOptions}
                    className="w-full"
                  />
                </div>
                <div className="min-w-[140px]">
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">
                    Academic year
                  </label>
                  <Select
                    value={filters.academic_year}
                    onChange={(e) => setFilters(prev => ({ ...prev, academic_year: e.target.value }))}
                    options={academicYearOptions}
                    className="w-full"
                  />
                </div>
                <p className="text-sm text-gray-500 ml-auto self-center">
                  {defaultsQuery.isLoading
                    ? 'Loading…'
                    : `${defaults.length} default${defaults.length === 1 ? '' : 's'}`}
                </p>
              </div>
            </div>
            {defaultsQuery.isLoading ? (
              <div className="p-8 text-center text-gray-500">
                <div className="inline-block h-6 w-6 animate-spin rounded-full border-2 border-gray-300 border-t-primary-600 mb-2" />
                <p>Loading defaults…</p>
              </div>
            ) : !defaults.length ? (
              <div className="py-12 text-center">
                <p className="text-gray-500">No default amounts for the selected filters.</p>
                <p className="text-sm text-gray-400 mt-1">
                  Use the form above to add a default amount for a fee, grade, and academic year.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Fee
                      </th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Grade
                      </th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Academic year
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Amount
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-28">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {defaults.map((row) => (
                      <tr
                        key={row.id}
                        className={editingDefault?.id === row.id ? 'bg-primary-50/50' : 'hover:bg-gray-50/50'}
                      >
                        <td className="px-4 py-3 text-sm font-medium text-gray-900">
                          {row.school_fee?.name || '—'}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-600">{row.grade_level}</td>
                        <td className="px-4 py-3 text-sm text-gray-600">{row.academic_year}</td>
                        <td className="px-4 py-3 text-sm text-right font-medium text-gray-900 tabular-nums">
                          {formatCurrency(row.amount)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleEditDefault(row)}
                              title="Edit amount"
                            >
                              <PencilSquareIcon className="w-4 h-4" />
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDeleteDefault(row)}
                              className="text-red-600 border-red-200 hover:bg-red-50"
                              title="Remove default"
                            >
                              <TrashIcon className="w-4 h-4" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'cashiering' && (
        <div className="space-y-6">
          <div>
            <h2 className="text-xl font-semibold text-gray-900">Cashiering (POS)</h2>
            <p className="text-sm text-gray-600">
              Search for a student and record a payment. Receipt number will be shown after saving.
            </p>
          </div>

          {lastReceipt && (
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-green-200 bg-green-50 px-5 py-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-green-100 text-green-700">
                  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                </div>
                <div>
                  <p className="text-sm font-medium text-green-800">
                    Payment recorded · Receipt #{lastReceipt.receipt_number}
                  </p>
                  <p className="text-sm text-green-700">
                    {lastReceipt.items?.length ?? 0} item
                    {(lastReceipt.items?.length ?? 0) === 1 ? '' : 's'} · Total{' '}
                    <span className="font-semibold">{formatCurrency(Number(lastReceipt.total_amount))}</span>
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setReceiptToPrint(lastReceipt)}
                className="border-green-300 text-green-700 hover:bg-green-100"
              >
                Print Receipt
              </Button>
            </div>
          )}

          {/* Customer + context */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-sm">
            <div className="flex flex-col lg:flex-row lg:items-end gap-4">
              <div className="flex-1 min-w-0">
                <label className="block text-sm font-medium text-gray-700 mb-1">Student</label>
                {selectedStudent ? (
                  <div className="flex items-center justify-between rounded-lg border border-primary-100 bg-primary-50 px-3 py-2.5">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-600 text-sm font-semibold text-white">
                        {`${selectedStudent.first_name?.[0] ?? ''}${selectedStudent.last_name?.[0] ?? ''}`.toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-primary-900">
                          {getStudentFullName(selectedStudent)}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-primary-700/80">
                          {selectedStudent.lrn && <span>LRN: {selectedStudent.lrn}</span>}
                          {(cashierGradeLevel || cashierSection) && (
                            <>
                              {selectedStudent.lrn && <span className="text-primary-300">•</span>}
                              <span>
                                {[cashierGradeLevel, cashierSection].filter(Boolean).join(' — ')}
                              </span>
                            </>
                          )}
                          {cashierLedgerQuery.isFetching && !cashierGradeLevel && (
                            <span className="text-primary-400">Loading…</span>
                          )}
                        </div>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSelectedStudent(null)
                        setStudentSearchTerm('')
                        closeTillReceipt()
                      }}
                    >
                      Change
                    </Button>
                  </div>
                ) : (
                  <div className="relative">
                    <Input
                      value={studentSearchTerm}
                      onChange={(e) => {
                        setStudentSearchTerm(e.target.value)
                        if (!e.target.value) setSelectedStudent(null)
                      }}
                      placeholder="Search by name or LRN (min 2 characters)"
                      className="w-full"
                    />
                    {studentSearchQuery.isFetching && (
                      <div className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                        Searching...
                      </div>
                    )}
                    {debouncedStudentSearch.length >= 2 && !selectedStudent && (
                      <div className="absolute z-10 mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg max-h-60 overflow-auto">
                        {studentSearchQuery.data?.data?.length ? (
                          studentSearchQuery.data.data.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => {
                                setSelectedStudent(s)
                                setStudentSearchTerm(getStudentFullName(s))
                                setDebouncedStudentSearch('')
                              }}
                              className="w-full px-4 py-2 text-left text-sm hover:bg-primary-50 flex flex-col"
                            >
                              <span className="font-medium text-gray-900">{getStudentFullName(s)}</span>
                              {s.lrn && <span className="text-xs text-gray-500">LRN: {s.lrn}</span>}
                            </button>
                          ))
                        ) : (
                          <div className="px-4 py-3 text-sm text-gray-500">No students found.</div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3 lg:w-[320px] shrink-0">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Academic year</label>
                  <Select
                    value={cashierPaymentForm.academic_year}
                    onChange={(e) =>
                      setCashierPaymentForm((prev) => ({ ...prev, academic_year: e.target.value }))
                    }
                    options={academicYearOptions}
                    className="w-full"
                    disabled={cashierBusy || editingPostedReceipt}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Payment date</label>
                  <Input
                    type="date"
                    value={cashierPaymentForm.payment_date}
                    onChange={(e) =>
                      setCashierPaymentForm((prev) => ({ ...prev, payment_date: e.target.value }))
                    }
                    disabled={cashierBusy}
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Receipts this student uploaded, read at the counter. Above the till
              because an approved one opens *in* it: the collection it posted fills the
              fields below, ready to be corrected or reprinted. Empty until somebody is
              picked — there is no queue to show for nobody. */}
          <ReceiptApprovalsView
            embedded
            studentId={selectedStudent?.id ?? null}
            onOpenApproved={openReceiptAtTill}
          />

          <form onSubmit={handleCashierTransactionSubmit} className="space-y-6">
            {/* Cart + checkout */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
              {/* Fees cart */}
              <div className="lg:col-span-2 bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                <div className="flex items-center justify-between border-b border-gray-100 px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-gray-900">
                      {editingPostedReceipt ? 'Receipt lines' : 'Fees to pay'}
                    </h3>
                    {editingPostedReceipt ? (
                      <span className="text-xs text-gray-400">
                        Receipt #{tillTransaction?.receipt_number}
                      </span>
                    ) : (
                      cashierLedgerQuery.isFetching && (
                        <span className="text-xs text-gray-400">Loading balances…</span>
                      )
                    )}
                  </div>
                  {editingPostedReceipt ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={closeTillReceipt}
                      disabled={cashierBusy}
                    >
                      Back to new payment
                    </Button>
                  ) : (
                    selectedStudent &&
                    cashierFeeBreakdown.some((f) => f.outstanding > 0) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setCashierLineAmounts((prev) => {
                            const next = { ...prev }
                            for (const fee of cashierFeeBreakdown) {
                              if (fee.outstanding > 0) next[fee.fee_id] = String(fee.outstanding)
                            }
                            return next
                          })
                        }
                        disabled={cashierBusy}
                      >
                        Pay all balances
                      </Button>
                    )
                  )}
                </div>

                {editingPostedReceipt ? (
                  <div className="divide-y divide-gray-100">
                    {tillReceiptLines.length ? (
                      tillReceiptLines.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-4 px-5 py-3"
                        >
                          <p className="min-w-0 truncate text-sm font-medium text-gray-900">
                            {item.school_fee?.name || item.additional_fee?.name || 'General / Other'}
                          </p>
                          <span className="shrink-0 text-sm font-medium tabular-nums text-gray-900">
                            {formatCurrency(Number(item.amount))}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="px-5 py-10 text-center text-sm text-gray-500">
                        This receipt posted without a per-fee breakdown.
                      </div>
                    )}
                    <p className="px-5 py-3 text-xs text-gray-500">
                      Amounts are fixed. What this receipt collected was settled when it was
                      approved, so changing it is a void request rather than an edit — the
                      details on the right can still be corrected, and the receipt reprinted.
                    </p>
                  </div>
                ) : !selectedStudent ? (
                  <div className="px-5 py-16 text-center">
                    <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-gray-100 text-gray-400">
                      <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.5 20.25a7.5 7.5 0 0115 0v.75H4.5v-.75z" />
                      </svg>
                    </div>
                    <p className="text-sm font-medium text-gray-600">No student selected</p>
                    <p className="text-sm text-gray-400">Search for a student above to load their outstanding fees.</p>
                  </div>
                ) : cashierFeeBreakdown.length === 0 && !cashierLedgerQuery.isFetching ? (
                  <div className="px-5 py-12 text-center text-sm text-gray-500">
                    No fees charged for {cashierPaymentForm.academic_year}.
                    <br />
                    Use the <span className="font-medium">General / Other payment</span> field below.
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100">
                    {cashierFeeBreakdown.map((fee) => {
                      const entered = Number(cashierLineAmounts[fee.fee_id]) || 0
                      const settled = fee.outstanding <= 0
                      return (
                        <div
                          key={fee.fee_id}
                          className="flex items-center gap-4 px-5 py-3 hover:bg-gray-50/60"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-gray-900">
                              {fee.fee_name}
                              {fee.is_additional && (
                                <span
                                  className={`ml-1.5 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
                                    fee.source === 'late_fee'
                                      ? 'bg-red-50 text-red-600'
                                      : 'bg-gray-100 text-gray-500'
                                  }`}
                                >
                                  {fee.source === 'late_fee' ? 'Late fee' : 'Additional'}
                                </span>
                              )}
                            </p>
                            <p className="text-xs text-gray-500">
                              {settled ? (
                                <span className="text-green-600">Fully paid</span>
                              ) : (
                                <>Balance: <span className="font-medium text-gray-700">{formatCurrency(fee.outstanding)}</span></>
                              )}
                            </p>
                            {Number(fee.general_applied ?? 0) > 0.01 && (
                              <p className="text-xs text-gray-400">
                                {formatCurrency(Number(fee.general_applied))} of a general
                                payment already applied here
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <div className="relative">
                              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-gray-400">₱</span>
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={cashierLineAmounts[fee.fee_id] ?? ''}
                                onChange={(e) =>
                                  setCashierLineAmounts((prev) => ({
                                    ...prev,
                                    [fee.fee_id]: e.target.value,
                                  }))
                                }
                                placeholder="0.00"
                                className={`w-32 pl-6 text-right ${entered > 0 ? 'border-primary-300 ring-1 ring-primary-100' : ''}`}
                                disabled={cashierBusy}
                              />
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                setCashierLineAmounts((prev) => ({
                                  ...prev,
                                  [fee.fee_id]: fee.outstanding > 0 ? String(fee.outstanding) : '',
                                }))
                              }
                              disabled={fee.outstanding <= 0 || cashierBusy}
                              title="Pay full balance"
                            >
                              Full
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {!editingPostedReceipt && (
                  <div className="border-t border-gray-100 px-5 py-4">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      General / Other payment{' '}
                      <span className="font-normal text-gray-400">(optional)</span>
                    </label>
                    <div className="relative max-w-xs">
                      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">₱</span>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={cashierGeneralAmount}
                        onChange={(e) => setCashierGeneralAmount(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-7"
                        disabled={cashierBusy}
                      />
                    </div>
                    {cashierFeeBreakdown.length === 0 && !cashierLedgerQuery.isFetching ? (
                      <p className="mt-1 text-xs text-gray-400">
                        Nothing is charged for {cashierPaymentForm.academic_year} yet, so there
                        are no fees to distribute this across — it posts as a General / Other
                        payment.
                      </p>
                    ) : (
                      <p className="mt-1 text-xs text-gray-400">
                        Spread across the balances above in whole pesos — the receipt names the
                        fees, so nothing is recorded as a General / Other payment.
                      </p>
                    )}

                    {/* Where the lump sum lands, before it is posted: the cashier is about
                        to print these lines, so they see them first and can retype any of
                        them on its own fee row. */}
                    {cashierGeneralPlan.shares.length > 0 && (
                      <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2">
                        <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">
                          Distributed to
                        </p>
                        <ul className="divide-y divide-gray-200/70">
                          {cashierGeneralPlan.shares.map((share) => (
                            <li
                              key={share.fee_id}
                              className="flex items-center justify-between gap-3 py-1"
                            >
                              <span className="min-w-0 truncate text-xs text-gray-600">
                                {share.fee_name}
                                {share.advance > 0 && (
                                  <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-700">
                                    {formatCurrency(share.advance)} advance
                                  </span>
                                )}
                              </span>
                              <span className="shrink-0 text-xs font-medium tabular-nums text-gray-900">
                                {formatCurrency(share.amount)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Checkout summary */}
              <div className="lg:col-span-1 lg:sticky lg:top-6 bg-white rounded-xl border border-gray-200 shadow-sm">
                <div className="border-b border-gray-100 px-5 py-3.5">
                  <h3 className="text-sm font-semibold text-gray-900">
                    {editingPostedReceipt ? 'Receipt details' : 'Payment summary'}
                  </h3>
                </div>
                <div className="space-y-4 px-5 py-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Mode of payment</label>
                    <Select
                      value={cashierPaymentForm.payment_method}
                      onChange={(e) =>
                        setCashierPaymentForm((prev) => ({ ...prev, payment_method: e.target.value }))
                      }
                      options={PAYMENT_METHOD_OPTIONS}
                      className="w-full"
                      disabled={cashierBusy}
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-3">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">
                        OR number <span className="font-normal text-gray-400">(optional)</span>
                      </label>
                      <Input
                        value={cashierPaymentForm.or_number}
                        onChange={(e) => {
                          setCashierPaymentForm((prev) => ({ ...prev, or_number: e.target.value }))
                          setCashierFieldErrors((prev) => ({ ...prev, or_number: [] }))
                        }}
                        placeholder="Official Receipt no."
                        error={cashierFieldErrors.or_number?.[0]}
                        disabled={cashierBusy}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">
                        Reference number <span className="font-normal text-gray-400">(optional)</span>
                      </label>
                      <Input
                        value={cashierPaymentForm.reference_number}
                        onChange={(e) => {
                          setCashierPaymentForm((prev) => ({ ...prev, reference_number: e.target.value }))
                          setCashierFieldErrors((prev) => ({ ...prev, reference_number: [] }))
                        }}
                        placeholder="e.g. check no., transaction id"
                        error={cashierFieldErrors.reference_number?.[0]}
                        disabled={cashierBusy}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">
                        Remarks <span className="font-normal text-gray-400">(optional)</span>
                      </label>
                      <Input
                        value={cashierPaymentForm.remarks}
                        onChange={(e) =>
                          setCashierPaymentForm((prev) => ({ ...prev, remarks: e.target.value }))
                        }
                        placeholder="Optional notes"
                        disabled={cashierBusy}
                      />
                    </div>
                  </div>

                  <div className="rounded-lg bg-gray-50 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-gray-500">
                        {summaryItemCount} item{summaryItemCount === 1 ? '' : 's'}
                      </span>
                      <span className="text-xs text-gray-400">
                        {editingPostedReceipt ? 'Collected' : 'Total due'}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-sm font-medium text-gray-700">
                        {editingPostedReceipt ? 'Receipt total' : 'Total to pay'}
                      </span>
                      <span className="text-2xl font-bold text-gray-900 tabular-nums">
                        {formatCurrency(summaryTotal)}
                      </span>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Amount tendered</label>
                      <div className="relative">
                        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">₱</span>
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          value={cashierTendered}
                          onChange={(e) => setCashierTendered(e.target.value)}
                          placeholder="0.00"
                          className="w-full pl-7 text-right"
                          disabled={cashierBusy || editingPostedReceipt}
                        />
                      </div>
                    </div>
                    {cashierTendered && (
                      <div className="flex items-center justify-between border-t border-gray-200 pt-3">
                        <span className="text-sm font-medium text-gray-700">Change due</span>
                        <span
                          className={`text-lg font-bold tabular-nums ${
                            cashierTenderedValue < summaryTotal ? 'text-red-600' : 'text-green-700'
                          }`}
                        >
                          {cashierTenderedValue < summaryTotal
                            ? 'Insufficient'
                            : formatCurrency(cashierChangeDue)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Suppressed when the failure already reads on the field that caused it —
                      a reused OR number does not need saying twice in the same card. */}
                  {cashierError && !hasCashierFieldError && (
                    <p className="text-sm text-red-600">{cashierError}</p>
                  )}

                  {editingPostedReceipt ? (
                    <div className="space-y-2">
                      <Button
                        type="submit"
                        loading={updateReceiptDetailsMutation.isPending}
                        className="w-full bg-primary-600 hover:bg-primary-700 text-white"
                      >
                        {updateReceiptDetailsMutation.isPending
                          ? 'Saving...'
                          : 'Save receipt details'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full"
                        onClick={() => setReceiptToPrint(tillTransaction)}
                      >
                        Print receipt
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="submit"
                      loading={createTransactionMutation.isPending}
                      disabled={!selectedStudent || cashierLineItems.length === 0}
                      className="w-full bg-primary-600 hover:bg-primary-700 text-white"
                    >
                      {createTransactionMutation.isPending
                        ? 'Recording...'
                        : `Record payment${cashierTotal > 0 ? ` · ${formatCurrency(cashierTotal)}` : ''}`}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </form>

          {receiptToPrint && selectedStudent && (
            <ReceiptPrintModal
              transaction={receiptToPrint}
              studentName={getStudentFullName(selectedStudent)}
              studentLrn={selectedStudent.lrn}
              onClose={() => setReceiptToPrint(null)}
            />
          )}
        </div>
      )}

      {view === 'ledger' && (
        <div className="space-y-6">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold text-gray-900">Student Ledger</h2>
              <p className="text-sm text-gray-600">
                Search for a student to view their finance ledger (charges, payments, discounts, and running balance).
              </p>
            </div>
            {selectedLedgerStudent && ledgerNoaQuery.data?.data && (
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setShowNoaOptions(true)}>
                  Notice of Account
                </Button>
                <Button variant="outline" size="sm" onClick={() => setShowBillingStatement(true)}>
                  Billing Statement
                </Button>
              </div>
            )}
          </div>

          <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm space-y-6">
            <div className="max-w-xl space-y-4">
              <label className="block text-sm font-medium text-gray-700">Student</label>
              <div className="relative">
                <Input
                  value={ledgerSearchTerm}
                  onChange={(e) => {
                    setLedgerSearchTerm(e.target.value)
                    if (!e.target.value) setSelectedLedgerStudent(null)
                  }}
                  placeholder="Search by name or LRN (min 2 characters)"
                  className="w-full"
                />
                {ledgerStudentSearchQuery.isFetching && (
                  <div className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                    Searching...
                  </div>
                )}
                {debouncedLedgerSearch.length >= 2 && !selectedLedgerStudent && (
                  <div className="absolute z-10 mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg max-h-60 overflow-auto">
                    {ledgerStudentSearchQuery.data?.data?.length ? (
                      ledgerStudentSearchQuery.data.data.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            setSelectedLedgerStudent(s)
                            setLedgerSearchTerm(getStudentFullName(s))
                            setDebouncedLedgerSearch('')
                          }}
                          className="w-full px-4 py-2 text-left text-sm hover:bg-primary-50 flex flex-col"
                        >
                          <span className="font-medium text-gray-900">{getStudentFullName(s)}</span>
                          {s.lrn && <span className="text-xs text-gray-500">LRN: {s.lrn}</span>}
                        </button>
                      ))
                    ) : (
                      <div className="px-4 py-3 text-sm text-gray-500">No students found.</div>
                    )}
                  </div>
                )}
              </div>
              {selectedLedgerStudent && (
                <div className="flex items-center justify-between rounded-lg border border-primary-100 bg-primary-50 px-3 py-2">
                  <span className="flex items-center gap-2 text-sm font-medium text-primary-900">
                    <span>
                      {getStudentFullName(selectedLedgerStudent)}
                      {selectedLedgerStudent.lrn && ` (LRN: ${selectedLedgerStudent.lrn})`}
                    </span>
                    {(ledgerQuery.data?.data?.grade_level || ledgerQuery.data?.data?.section) && (
                      <>
                        <span className="text-primary-300">•</span>
                        <span className="font-normal text-primary-700">
                          {[ledgerQuery.data?.data?.grade_level, ledgerQuery.data?.data?.section]
                            .filter(Boolean)
                            .join(' - ')}
                        </span>
                      </>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <Select
                      value={ledgerAcademicYear}
                      onChange={(e) => setLedgerAcademicYear(e.target.value)}
                      options={academicYearOptions}
                      className="w-40"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSelectedLedgerStudent(null)
                        setLedgerSearchTerm('')
                      }}
                    >
                      Clear
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {selectedLedgerStudent && (
              <>
                {ledgerQuery.data?.data?.available_academic_years?.length &&
                  !ledgerQuery.data.data.available_academic_years.includes(ledgerAcademicYear) && (
                    <p className="text-sm text-amber-600">
                      No ledger data for {ledgerAcademicYear}. Available:{' '}
                      {ledgerQuery.data.data.available_academic_years.join(', ')}
                    </p>
                  )}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                    <p className="text-sm text-gray-500">Balance Forward</p>
                    <p className="text-xl font-semibold text-gray-900 tabular-nums">
                      ₱ {Number(ledgerQuery.data?.data?.totals?.balance_forward ?? 0).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                  </div>
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                    <p className="text-sm text-gray-500">Charges</p>
                    <p className="text-xl font-semibold text-gray-900 tabular-nums">
                      ₱ {Number(ledgerQuery.data?.data?.totals?.charges ?? 0).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                  </div>
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                    <p className="text-sm text-gray-500">Discounts</p>
                    <p className="text-xl font-semibold text-gray-900 tabular-nums">
                      ₱ {Number(ledgerQuery.data?.data?.totals?.discounts ?? 0).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                  </div>
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                    <p className="text-sm text-gray-500">Payments</p>
                    <p className="text-xl font-semibold text-gray-900 tabular-nums">
                      ₱ {Number(ledgerQuery.data?.data?.totals?.payments ?? 0).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                  </div>
                  <div className="rounded-lg border border-gray-200 bg-primary-50 p-4">
                    <p className="text-sm text-gray-600 font-medium">Current Balance</p>
                    <p className="text-xl font-semibold text-primary-900 tabular-nums">
                      ₱ {Number(ledgerQuery.data?.data?.totals?.balance ?? 0).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                  </div>
                </div>

                {canManagePaymentPlan && (
                <div className="rounded-xl border border-gray-200 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-gray-100">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900">Payment Plan</h3>
                      {ledgerQuery.data?.data?.payment_plan ? (
                        <p className="text-xs text-gray-500">
                          <span className="font-medium text-gray-700">
                            {ledgerQuery.data.data.payment_plan.name || 'Assigned plan'}
                          </span>{' '}
                          · {ledgerQuery.data.data.payment_plan.installment_count} installments ·
                          drives the Payment Schedule view for{' '}
                          <span className="font-medium">{ledgerAcademicYear}</span>.
                        </p>
                      ) : (
                        <p className="text-xs text-amber-600">
                          No plan assigned for {ledgerAcademicYear} — the schedule falls back to an
                          even split until one is set.
                        </p>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowLedgerPlanPicker((prev) => !prev)}
                    >
                      {showLedgerPlanPicker
                        ? 'Cancel'
                        : ledgerQuery.data?.data?.payment_plan
                          ? 'Change Plan'
                          : 'Set Plan'}
                    </Button>
                  </div>

                  {showLedgerPlanPicker && (
                    <div className="p-4 border-b border-gray-100 bg-gray-50/50">
                      <p className="text-xs text-gray-500 mb-3">
                        Changing the plan re-splits the outstanding balance across the new
                        installments. Payments already collected keep their receipts and are
                        re-applied to the new schedule oldest-first.
                      </p>
                      <PaymentPlanPicker
                        plans={ledgerActivePlansQuery.data?.data || []}
                        plansLoading={ledgerActivePlansQuery.isLoading}
                        loading={setLedgerPaymentPlanMutation.isPending}
                        currentPlanId={
                          ledgerQuery.data?.data?.payment_plan?.payment_plan_id ?? undefined
                        }
                        withNote
                        onSelect={(paymentPlanId, note) =>
                          setLedgerPaymentPlanMutation.mutate({
                            payment_plan_id: paymentPlanId,
                            note,
                          })
                        }
                      />
                    </div>
                  )}

                  <div className="p-4">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-3">
                      Plan Change History
                    </h4>
                    <PaymentPlanHistoryTable
                      changes={ledgerPlanHistoryQuery.data?.data || []}
                      loading={ledgerPlanHistoryQuery.isLoading}
                      emptyMessage={`No plan changes recorded for ${ledgerAcademicYear}.`}
                    />
                  </div>
                </div>
                )}

                <div className="rounded-xl border border-gray-200 bg-white">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900">Apply Discount</h3>
                      <p className="text-xs text-gray-500">
                        Add a one-off discount for this student for{' '}
                        <span className="font-medium">{ledgerAcademicYear}</span>.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowLedgerDiscount((prev) => !prev)}
                    >
                      {showLedgerDiscount ? 'Cancel' : 'New Discount'}
                    </Button>
                  </div>
                  {showLedgerDiscount && (
                    <form
                      className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4"
                      onSubmit={handleLedgerDiscountSubmit}
                    >
                      {defaultDiscountOptions.length > 0 && (
                        <div className="md:col-span-2">
                          <label className="block text-sm font-medium text-gray-700 mb-1.5">
                            Use a default discount
                          </label>
                          <Select
                            value={ledgerDiscountForm.default_discount_id}
                            onChange={(e) => handleSelectDefaultDiscount(e.target.value)}
                            options={[
                              { value: '', label: 'None — enter manually' },
                              ...defaultDiscountOptions.map((discount: DefaultDiscount) => ({
                                value: discount.id,
                                label:
                                  discount.discount_type === 'percentage'
                                    ? `${discount.name} (${Number(discount.value)}%)`
                                    : `${discount.name} (₱${Number(discount.value).toFixed(2)})`,
                              })),
                            ]}
                            className="w-full"
                          />
                          <p className="mt-1 text-xs text-gray-500">
                            Pick a saved discount to fill in the type and amount automatically. You can
                            still adjust the fields below.
                          </p>
                        </div>
                      )}
                      <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1.5">
                          Discount Type
                        </label>
                        <Select
                          value={ledgerDiscountForm.discount_type}
                          onChange={(e) => {
                            const discountType = e.target.value as 'fixed' | 'percentage'
                            setLedgerDiscountForm((prev) => ({
                              ...prev,
                              default_discount_id: '',
                              discount_type: discountType,
                            }))
                            setLedgerDiscountAllocations((prev) => [
                              {
                                school_fee_id: prev[0]?.school_fee_id ?? '',
                                value: discountType === 'fixed' ? ledgerDiscountForm.value : '',
                              },
                            ])
                          }}
                          options={[
                            { value: 'fixed', label: 'Fixed Amount' },
                            { value: 'percentage', label: 'Percentage' },
                          ]}
                          className="w-full"
                        />
                      </div>
                      <Input
                        label={
                          ledgerDiscountForm.discount_type === 'percentage'
                            ? 'Percentage (%)'
                            : 'Discount Amount'
                        }
                        type="number"
                        min="0"
                        step="0.01"
                        value={ledgerDiscountForm.value}
                        onChange={(e) => {
                          const nextValue = e.target.value
                          setLedgerDiscountForm((prev) => ({
                            ...prev,
                            default_discount_id: '',
                            value: nextValue,
                          }))
                          setLedgerDiscountAllocations((prev) =>
                            prev.length === 1 ? [{ ...prev[0], value: nextValue }] : prev
                          )
                        }}
                      />
                      <div className="md:col-span-2">
                        <div className="flex items-center justify-between mb-1.5">
                          <label className="block text-sm font-medium text-gray-700">
                            Apply To
                          </label>
                          {ledgerDiscountForm.discount_type === 'fixed' &&
                            ledgerDiscountAllocations.length > 1 && (
                              <span
                                className={`text-xs font-medium ${
                                  ledgerDiscountRemaining === 0
                                    ? 'text-green-600'
                                    : 'text-amber-600'
                                }`}
                              >
                                {ledgerDiscountRemaining === 0
                                  ? 'Fully allocated'
                                  : ledgerDiscountRemaining > 0
                                    ? `₱${ledgerDiscountRemaining.toFixed(2)} left to allocate`
                                    : `₱${Math.abs(ledgerDiscountRemaining).toFixed(2)} over the discount amount`}
                              </span>
                            )}
                        </div>
                        <div className="space-y-2">
                          {ledgerDiscountAllocations.map((allocation, index) => (
                            <div key={index} className="flex items-center gap-2">
                              <Select
                                value={allocation.school_fee_id}
                                onChange={(e) =>
                                  setLedgerDiscountAllocations((prev) =>
                                    prev.map((row, i) =>
                                      i === index ? { ...row, school_fee_id: e.target.value } : row
                                    )
                                  )
                                }
                                options={[
                                  { value: '', label: 'All charges (whole year)' },
                                  ...(feesQuery.data?.data || []).map((fee: SchoolFee) => ({
                                    value: fee.id,
                                    label: fee.name,
                                  })),
                                ]}
                                className="w-full"
                              />
                              {ledgerDiscountAllocations.length > 1 && (
                                <>
                                  <div className="w-40 shrink-0">
                                    <Input
                                      type="number"
                                      min="0"
                                      step="0.01"
                                      placeholder="Amount"
                                      value={allocation.value}
                                      onChange={(e) =>
                                        setLedgerDiscountAllocations((prev) =>
                                          prev.map((row, i) =>
                                            i === index ? { ...row, value: e.target.value } : row
                                          )
                                        )
                                      }
                                    />
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLedgerDiscountAllocations((prev) => {
                                        const next = prev.filter((_, i) => i !== index)
                                        return next.length === 1
                                          ? [{ ...next[0], value: ledgerDiscountForm.value }]
                                          : next
                                      })
                                    }
                                    className="p-2 text-gray-400 hover:text-red-600 shrink-0"
                                    aria-label="Remove this allocation"
                                  >
                                    <TrashIcon className="w-4 h-4" />
                                  </button>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                        {ledgerDiscountForm.discount_type === 'fixed' && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setLedgerDiscountAllocations((prev) => [
                                  ...prev,
                                  {
                                    school_fee_id: '',
                                    value:
                                      ledgerDiscountRemaining > 0
                                        ? ledgerDiscountRemaining.toFixed(2)
                                        : '',
                                  },
                                ])
                              }
                              className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-primary-600 hover:text-primary-700"
                            >
                              <PlusIcon className="w-4 h-4" />
                              Add another fee
                            </button>
                            {ledgerDiscountAllocations.length > 1 && (
                              <p className="mt-1 text-xs text-gray-500">
                                Split the discount across the selected fees. The amounts must add
                                up to the total discount amount.
                              </p>
                            )}
                          </>
                        )}
                      </div>
                      <Input
                        label="Description (optional)"
                        value={ledgerDiscountForm.description}
                        onChange={(e) =>
                          setLedgerDiscountForm((prev) => ({
                            ...prev,
                            description: e.target.value,
                          }))
                        }
                        placeholder="e.g. Sibling discount, Scholarship"
                      />
                      {ledgerDiscountError && (
                        <p className="md:col-span-2 text-sm text-red-600">{ledgerDiscountError}</p>
                      )}
                      <div className="md:col-span-2 flex justify-end">
                        <Button
                          type="submit"
                          loading={createLedgerDiscountMutation.isPending}
                          className="bg-primary-600 hover:bg-primary-700 text-white"
                        >
                          Save Discount
                        </Button>
                      </div>
                    </form>
                  )}
                </div>

                <div className="rounded-xl border border-gray-200 bg-white">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                        <PlusIcon className="w-4 h-4 text-primary-600" />
                        Additional Fees
                      </h3>
                      <p className="text-xs text-gray-500">
                        Extra fees specific to this student for{' '}
                        <span className="font-medium">{ledgerAcademicYear}</span>, beyond the standard
                        grade-level fees.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowLedgerAdditionalFee((prev) => !prev)}
                    >
                      {showLedgerAdditionalFee ? 'Cancel' : 'New Fee'}
                    </Button>
                  </div>
                  {showLedgerAdditionalFee && (
                    <form
                      className="p-4 grid grid-cols-1 sm:grid-cols-3 gap-4"
                      onSubmit={handleLedgerAdditionalFeeSubmit}
                    >
                      {/* Always shown: hiding it when nothing loads leaves no clue why. */}
                      <div className="sm:col-span-3">
                        <label className="block text-sm font-medium text-gray-700 mb-1.5">
                          Search a saved student fee
                        </label>
                        <Autocomplete
                          value={selectedStudentFeeOption}
                          onChange={(option) => handleSelectStudentFee(option?.id ?? '')}
                          options={studentFeeAutocompleteOptions}
                          placeholder={
                            ledgerStudentFeesQuery.isLoading
                              ? 'Loading student fees...'
                              : 'Type to search student fees...'
                          }
                          loading={ledgerStudentFeesQuery.isLoading}
                        />
                        {ledgerStudentFeesQuery.isError ? (
                          <p className="mt-1 text-xs text-red-600">
                            Could not load saved student fees. You can still type the fee below.
                          </p>
                        ) : !ledgerStudentFeesQuery.isLoading &&
                          studentFeeAutocompleteOptions.length === 0 ? (
                          <p className="mt-1 text-xs text-gray-500">
                            No active student fees yet — add them under{' '}
                            <NavLink
                              to="/finance/student-fees"
                              className="font-medium text-primary-600 hover:text-primary-700"
                            >
                              Setup → Student Fees
                            </NavLink>
                            , or just type the fee below.
                          </p>
                        ) : (
                          <p className="mt-1 text-xs text-gray-500">
                            Pick a saved student fee to fill in the name and amount automatically, or
                            just type the fields below.
                          </p>
                        )}
                      </div>
                      <Input
                        label="Fee Name"
                        value={ledgerAdditionalFeeForm.name}
                        onChange={(e) =>
                          setLedgerAdditionalFeeForm((prev) => ({
                            ...prev,
                            student_fee_id: '',
                            name: e.target.value,
                          }))
                        }
                        placeholder="e.g. Lab Fee, Field Trip"
                      />
                      <Input
                        label="Amount (PHP)"
                        type="number"
                        min="0"
                        step="0.01"
                        value={ledgerAdditionalFeeForm.amount}
                        onChange={(e) =>
                          setLedgerAdditionalFeeForm((prev) => ({ ...prev, amount: e.target.value }))
                        }
                        placeholder="0.00"
                      />
                      <Input
                        label="Description (optional)"
                        value={ledgerAdditionalFeeForm.description}
                        onChange={(e) =>
                          setLedgerAdditionalFeeForm((prev) => ({ ...prev, description: e.target.value }))
                        }
                        placeholder="Optional note"
                      />
                      <div className="sm:col-span-3">
                        <label className="block text-sm font-medium text-gray-700 mb-1.5">
                          Billing Basis
                        </label>
                        <Select
                          value={ledgerAdditionalFeeForm.billing_type}
                          onChange={(e) =>
                            setLedgerAdditionalFeeForm((prev) => ({
                              ...prev,
                              billing_type: e.target.value as FeeBillingType,
                            }))
                          }
                          options={BILLING_TYPE_OPTIONS}
                          className="w-full sm:w-72"
                        />
                        <p className="mt-1 text-xs text-gray-500">
                          {ledgerAdditionalFeeForm.billing_type === 'installment'
                            ? 'This fee is added to the payable the plan divides, so every remaining installment grows.'
                            : 'This fee is collected on its own and stays out of the Payment Schedule — it shows under Fees.'}
                        </p>
                      </div>
                      {ledgerAdditionalFeeError && (
                        <p className="sm:col-span-3 text-sm text-red-600">{ledgerAdditionalFeeError}</p>
                      )}
                      <div className="sm:col-span-3 flex justify-end">
                        <Button
                          type="submit"
                          loading={createLedgerAdditionalFeeMutation.isPending}
                          className="bg-primary-600 hover:bg-primary-700 text-white"
                        >
                          Add Additional Fee
                        </Button>
                      </div>
                    </form>
                  )}
                  {(ledgerAdditionalFeesQuery.data?.data?.length ?? 0) > 0 && (
                    <div className="px-4 pb-4 overflow-x-auto">
                      <table className="min-w-full divide-y divide-gray-200">
                        <thead className="bg-gray-50">
                          <tr>
                            <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Name</th>
                            <th className="px-4 py-2 text-right text-xs font-medium text-gray-500 uppercase">Amount</th>
                            <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Billing</th>
                            <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Description</th>
                            <th className="px-4 py-2 text-right text-xs font-medium text-gray-500 uppercase w-20">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-200 bg-white">
                          {ledgerAdditionalFeesQuery.data?.data?.map((fee) => {
                            const isLateFee = fee.source === 'late_fee'
                            const isWaived = Boolean(fee.deleted_at)
                            return (
                            <tr
                              key={fee.id}
                              className={
                                isWaived
                                  ? 'bg-gray-50 text-gray-400'
                                  : isLateFee
                                    ? 'bg-red-50/40'
                                    : undefined
                              }
                            >
                              <td className="px-4 py-2 text-sm font-medium text-gray-900">
                                <span className={isWaived ? 'line-through text-gray-400' : undefined}>
                                  {fee.name}
                                </span>
                                {isLateFee && !isWaived && (
                                  <span className="ml-1.5 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-red-700">
                                    Auto
                                  </span>
                                )}
                                {isWaived && (
                                  <span className="ml-1.5 rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-gray-600">
                                    Waived
                                  </span>
                                )}
                                {isWaived && isLateFee && (
                                  <span className="block text-[11px] font-normal text-amber-700 mt-0.5">
                                    This installment will never be re-charged while the waiver stands.
                                  </span>
                                )}
                              </td>
                              <td
                                className={`px-4 py-2 text-sm text-right tabular-nums ${
                                  isWaived ? 'text-gray-400 line-through' : 'text-gray-900'
                                }`}
                              >
                                {formatCurrency(fee.amount)}
                              </td>
                              <td className="px-4 py-2 text-sm">
                                {isLateFee ? (
                                  <span
                                    className="text-xs text-gray-500"
                                    title="Charged against one installment and collected with it"
                                  >
                                    With installment {fee.installment_sequence ?? '—'}
                                  </span>
                                ) : (
                                  <span
                                    className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                                      isWaived
                                        ? 'bg-gray-100 text-gray-400'
                                        : (fee.billing_type ?? 'cash') === 'installment'
                                          ? 'bg-indigo-100 text-indigo-700'
                                          : 'bg-emerald-100 text-emerald-700'
                                    }`}
                                  >
                                    {BILLING_TYPE_LABELS[fee.billing_type ?? 'cash']}
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-2 text-sm text-gray-600">
                                {isWaived ? (
                                  <span className="text-xs text-gray-500">
                                    {fee.waive_note || 'No reason recorded'}
                                    {fee.waived_by_name ? ` — ${fee.waived_by_name}` : ''}
                                    {fee.deleted_at ? ` · ${formatDate(fee.deleted_at)}` : ''}
                                  </span>
                                ) : (
                                  fee.description || '—'
                                )}
                              </td>
                              <td className="px-4 py-2">
                                <div className="flex justify-end">
                                  {isWaived ? (
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      loading={restoreLedgerAdditionalFeeMutation.isPending}
                                      onClick={() => {
                                        if (
                                          window.confirm(
                                            isLateFee
                                              ? 'Restore this waived late fee? It goes back on the balance at the amount originally charged.'
                                              : 'Restore this fee to the balance?'
                                          )
                                        ) {
                                          restoreLedgerAdditionalFeeMutation.mutate(fee.id)
                                        }
                                      }}
                                      className="text-primary-700 border-primary-200 hover:bg-primary-50"
                                      title="Restore fee"
                                    >
                                      <ArrowUturnLeftIcon className="w-4 h-4" />
                                    </Button>
                                  ) : (
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={() => {
                                        // Deleting an auto-charged late fee is how finance waives
                                        // it, and the waiver is permanent — so a reason is required.
                                        if (isLateFee) {
                                          const note = window.prompt(
                                            'Waive this late fee?\n\nIt leaves the balance and this installment is never charged again. Give a reason (required):'
                                          )
                                          if (note === null) return
                                          if (!note.trim()) {
                                            toast.error('A reason is required to waive a late fee.')
                                            return
                                          }
                                          deleteLedgerAdditionalFeeMutation.mutate({
                                            id: fee.id,
                                            note: note.trim(),
                                          })
                                          return
                                        }
                                        if (window.confirm('Remove this additional fee?')) {
                                          deleteLedgerAdditionalFeeMutation.mutate({ id: fee.id })
                                        }
                                      }}
                                      className="text-red-600 border-red-200 hover:bg-red-50"
                                      title={isLateFee ? 'Waive late fee' : 'Remove fee'}
                                    >
                                      <TrashIcon className="w-4 h-4" />
                                    </Button>
                                  )}
                                </div>
                              </td>
                            </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-lg font-semibold text-gray-900">Ledger View</h3>
                    <div className="flex rounded-lg border border-gray-200 overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setLedgerViewMode('entries')}
                        className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                          ledgerViewMode === 'entries'
                            ? 'bg-primary-600 text-white'
                            : 'bg-white text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        Entries
                      </button>
                      <button
                        type="button"
                        onClick={() => setLedgerViewMode('schedule')}
                        className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                          ledgerViewMode === 'schedule'
                            ? 'bg-primary-600 text-white'
                            : 'bg-white text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        Payment Schedule
                      </button>
                      <button
                        type="button"
                        onClick={() => setLedgerViewMode('fees')}
                        className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                          ledgerViewMode === 'fees'
                            ? 'bg-primary-600 text-white'
                            : 'bg-white text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        Fees
                      </button>
                    </div>
                  </div>

                  {ledgerViewMode === 'entries' && (
                    <>
                  {ledgerQuery.isLoading ? (
                    <p className="text-gray-500">Loading ledger...</p>
                  ) : (
                    <div className="overflow-x-auto rounded-lg border border-gray-200">
                      <table className="min-w-full divide-y divide-gray-200">
                        <thead className="bg-gray-50">
                          <tr>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                              Type
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                              Description
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                              Date
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                              OR Number
                            </th>
                            <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                              Amount
                            </th>
                            <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                              Subtotal
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                              Processed By
                            </th>
                            {showLedgerActions && (
                              <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                                Action
                              </th>
                            )}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-200 bg-white">
                          {(() => {
                            // Columns after Subtotal: Processed By, plus Action when it is drawn.
                            const trailingColSpan = showLedgerActions ? 2 : 1
                            const formatPeso = (value: number) =>
                              `₱ ${value.toLocaleString('en-PH', {
                                minimumFractionDigits: 2,
                                maximumFractionDigits: 2,
                              })}`
                            const groupHeader = (
                              key: string,
                              label: string,
                              items: { entry: StudentLedgerEntry }[],
                              level: 0 | 1 | 2,
                              remarks: string[] = []
                            ) => (
                              <tr
                                key={key}
                                className={
                                  level === 0 ? 'bg-gray-100' : level === 1 ? 'bg-gray-50' : 'bg-white'
                                }
                              >
                                <td
                                  colSpan={5}
                                  className={`px-4 py-2 text-xs ${
                                    level === 0
                                      ? 'font-semibold uppercase text-gray-800'
                                      : level === 1
                                      ? 'pl-8 font-semibold text-gray-700'
                                      : 'pl-12 font-medium text-gray-500'
                                  }`}
                                >
                                  <span className={level === 1 ? 'font-mono' : undefined}>{label}</span>
                                  <span className="ml-2 font-normal normal-case text-gray-400">
                                    ({items.length} {items.length === 1 ? 'entry' : 'entries'})
                                  </span>
                                  {remarks.length > 0 && (
                                    <p className="mt-0.5 font-normal normal-case text-gray-500 whitespace-pre-line">
                                      <span className="font-medium text-gray-600">Remarks:</span>{' '}
                                      {remarks.join(' · ')}
                                    </p>
                                  )}
                                </td>
                                <td
                                  className={`px-4 py-2 text-right tabular-nums ${
                                    level === 0
                                      ? 'text-sm font-semibold text-gray-900'
                                      : level === 1
                                      ? 'text-sm font-medium text-gray-800'
                                      : 'text-xs text-gray-600'
                                  }`}
                                >
                                  {formatPeso(sumLedgerAmounts(items))}
                                </td>
                                <td colSpan={trailingColSpan} />
                              </tr>
                            )

                            const renderLedgerEntryRow = (entry: StudentLedgerEntry, index: number) => (
                              <tr
                                key={
                                  `${entry.type}-${entry.payment_id ?? entry.discount_id ?? entry.fee_id ?? index}`
                                }
                                className={
                                  entry.voided
                                    ? 'bg-gray-50'
                                    : entry.source === 'late_fee'
                                    ? 'bg-red-50/40'
                                    : undefined
                                }
                              >
                                <td className="px-4 py-3 text-sm text-gray-600 capitalize">
                                  {entry.type.replace('_', ' ')}
                                </td>
                                <td className="px-4 py-3 text-sm text-gray-700">
                                  <span className={entry.voided ? 'line-through text-gray-400' : undefined}>
                                    {entry.description}
                                  </span>
                                  {entry.source === 'late_fee' && !entry.voided && (
                                    <span
                                      className="ml-2 inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-red-700"
                                      title="Charged automatically for an overdue installment"
                                    >
                                      Late fee
                                    </span>
                                  )}
                                  {entry.voided && (
                                    <span
                                      className="ml-2 inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-red-700"
                                      title={entry.void_note ? `Reason: ${entry.void_note}${entry.voided_by ? ` — by ${entry.voided_by}` : ''}` : 'Voided'}
                                    >
                                      Voided
                                    </span>
                                  )}
                                </td>
                                <td className="px-4 py-3 text-sm text-gray-600">
                                  {entry.date ?? '—'}
                                </td>
                                <td className="px-4 py-3 text-sm text-gray-600 font-mono">
                                  {entry.or_number ?? '—'}
                                </td>
                                <td
                                  className={`px-4 py-3 text-sm text-right tabular-nums ${
                                    entry.voided
                                      ? 'text-gray-400 line-through'
                                      : entry.amount < 0
                                      ? 'text-red-600'
                                      : 'text-gray-900'
                                  }`}
                                >
                                  ₱ {Number(entry.amount).toLocaleString('en-PH', {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  })}
                                </td>
                                <td className="px-4 py-3" />
                                <td className="px-4 py-3 text-sm text-gray-600">
                                  {entry.processed_by ?? '—'}
                                </td>
                                {showLedgerActions && (
                                  <td className="px-4 py-3 text-sm text-right">
                                    {canRequestVoid &&
                                    entry.type === 'payment' &&
                                    !entry.voided &&
                                    entry.receipt_number ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setVoidEntry(entry)
                                          setVoidNote('')
                                        }}
                                        className="text-red-600 hover:text-red-700 font-medium"
                                      >
                                        Void
                                      </button>
                                    ) : canVoidDiscount &&
                                      entry.type === 'discount' &&
                                      !entry.voided &&
                                      entry.discount_id &&
                                      (entry.discount_scope === 'student' ||
                                        entry.discount_scope === 'grade_level') ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setVoidDiscountEntry(entry)
                                          setVoidDiscountNote('')
                                        }}
                                        className="text-red-600 hover:text-red-700 font-medium"
                                      >
                                        Void
                                      </button>
                                    ) : (
                                      <span className="text-gray-300">—</span>
                                    )}
                                  </td>
                                )}
                              </tr>
                            )

                            return groupLedgerEntries(ledgerQuery.data?.data?.entries ?? []).map((typeGroup) => (
                              <React.Fragment key={typeGroup.key}>
                                {groupHeader(`type-${typeGroup.key}`, typeGroup.label, typeGroup.entries, 0)}
                                {typeGroup.children.map((orGroup) => (
                                  <React.Fragment key={orGroup.key}>
                                    {groupHeader(
                                      `or-${typeGroup.key}-${orGroup.key}`,
                                      orGroup.label,
                                      orGroup.entries,
                                      1,
                                      // The cashier's remark from the payment summary, copied onto
                                      // every line of the receipt. Entries without an OR number are
                                      // unrelated to one another, so their remarks are not pooled.
                                      orGroup.key
                                        ? [
                                            ...new Set(
                                              orGroup.entries
                                                .map(({ entry }) => entry.remarks?.trim() ?? '')
                                                .filter(Boolean)
                                            ),
                                          ]
                                        : []
                                    )}
                                    {orGroup.children.map((dateGroup) => (
                                      <React.Fragment key={dateGroup.key}>
                                        {groupHeader(
                                          `date-${typeGroup.key}-${orGroup.key}-${dateGroup.key}`,
                                          dateGroup.label,
                                          dateGroup.entries,
                                          2
                                        )}
                                        {dateGroup.entries.map(({ entry, index }) => renderLedgerEntryRow(entry, index))}
                                      </React.Fragment>
                                    ))}
                                  </React.Fragment>
                                ))}
                              </React.Fragment>
                            ))
                          })()}
                          {!ledgerQuery.data?.data?.entries?.length && (
                            <tr>
                              <td
                                colSpan={showLedgerActions ? 8 : 7}
                                className="px-4 py-8 text-center text-gray-500"
                              >
                                No ledger entries for this academic year.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                    </>
                  )}

                  {ledgerViewMode === 'schedule' && (() => {
                    const ledger = ledgerQuery.data?.data
                    const totals = ledger?.totals
                    const balanceForward = totals?.balance_forward ?? 0
                    // Cash-basis fees never entered the schedule, so they are not part of
                    // what it amortizes — they are reported on their own below and in Fees.
                    const cashBasis = ledger?.cash_basis
                    const cashCharges = cashBasis?.charges ?? 0
                    const cashPaid = cashBasis?.paid ?? 0
                    const totalPayable =
                      balanceForward + (totals?.charges ?? 0) - (totals?.discounts ?? 0) - cashCharges
                    const startYear = Number(ledgerAcademicYear.split('-')[0]) || currentYear
                    const allEntries = ledger?.entries ?? []
                    // Voided payments stay listed for audit but never count as collected.
                    const activePayments = allEntries.filter((e) => e.type === 'payment' && !e.voided)
                    // Money collected against a cash-basis fee settles that fee, so it must
                    // not fill a schedule period it was never owed to.
                    const cashFeeIds = new Set(
                      (ledger?.fee_breakdown ?? [])
                        .filter((f) => f.is_additional && (f.billing_type ?? 'cash') === 'cash')
                        .map((f) => f.fee_id)
                    )
                    const schedulePayments = activePayments.filter(
                      (p) => !(p.fee_id && cashFeeIds.has(p.fee_id))
                    )
                    const planInstallments = ledger?.installments ?? []
                    const plan = ledger?.payment_plan
                    // A recalculated plan cannot be settled cumulatively. Money paid in one
                    // period has already lowered the periods after it, so letting a surplus
                    // also fill their Cumulative Due would collect it twice — July's 7,900 on
                    // 23,700 would read as settling August through October as well. The server
                    // states what each period still owes, and that is what is billed.
                    const isRecalculated = plan?.schedule_mode === 'reamortizing'

                    // A late fee is charged against one installment, and the payment that
                    // settles it points at the fee row — map fee back to installment so the
                    // collection lands on the period that incurred it.
                    const lateFeeSequenceByFee = new Map<string, number>()
                    for (const e of allEntries) {
                      if (e.type === 'charge' && e.source === 'late_fee' && e.fee_id && e.installment_sequence) {
                        lateFeeSequenceByFee.set(e.fee_id, e.installment_sequence)
                      }
                    }
                    const lateFeePaidBySequence: Record<number, number> = {}
                    for (const p of activePayments) {
                      if (p.source !== 'late_fee' || !p.fee_id) continue
                      const sequence = lateFeeSequenceByFee.get(p.fee_id)
                      if (!sequence) continue
                      lateFeePaidBySequence[sequence] =
                        (lateFeePaidBySequence[sequence] ?? 0) + Math.abs(p.amount)
                    }

                    type SchedulePeriod = {
                      key: string
                      label: string
                      sublabel?: string
                      monthLabel: string
                      due: number
                      paid: number
                      // What this period alone still owes, as the server states it. Set only on
                      // a recalculated plan, where it cannot be derived from due minus paid.
                      outstanding?: number
                      // Closed short on a recalculated plan: already re-divided into the
                      // periods after it, so it is history rather than something to collect.
                      carried?: boolean
                      // Months elapsed since the first scheduled due date; drives quarter grouping.
                      monthOffset: number
                    }

                    let periods: SchedulePeriod[]

                    if (planInstallments.length > 0) {
                      // The student's assigned plan is authoritative: it carries the real
                      // installment amounts (even split or share percentages), due dates and
                      // the payments already allocated to each.
                      const firstDue = new Date(`${planInstallments[0].due_date}T00:00:00`)
                      const firstMonthIndex = firstDue.getFullYear() * 12 + firstDue.getMonth()

                      periods = planInstallments.map((inst) => {
                        const due = new Date(`${inst.due_date}T00:00:00`)
                        return {
                          key: `installment-${inst.sequence}`,
                          label: inst.label,
                          sublabel: `Due ${due.toLocaleDateString('en-PH', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                          })}`,
                          monthLabel: due.toLocaleDateString('en-PH', { month: 'short', year: 'numeric' }),
                          // The plan splits principal only, so an overdue fee is added back here —
                          // it is collected together with the installment that incurred it.
                          due: inst.amount + (inst.late_fee_amount ?? 0),
                          paid: inst.paid_amount + (lateFeePaidBySequence[inst.sequence] ?? 0),
                          // Already net of what was collected against both the principal and
                          // any surcharge, and zero on a period that was carried forward.
                          outstanding: isRecalculated ? inst.outstanding_amount : undefined,
                          carried: inst.rolled_forward === true,
                          monthOffset: due.getFullYear() * 12 + due.getMonth() - firstMonthIndex,
                        }
                      })
                    } else {
                      // No plan assigned — fall back to an even split across the school year and
                      // bucket collections by the month they were received.
                      const schoolMonths = [
                        { month: 6, year: startYear, label: 'June' },
                        { month: 7, year: startYear, label: 'July' },
                        { month: 8, year: startYear, label: 'August' },
                        { month: 9, year: startYear, label: 'September' },
                        { month: 10, year: startYear, label: 'October' },
                        { month: 11, year: startYear, label: 'November' },
                        { month: 12, year: startYear, label: 'December' },
                        { month: 1, year: startYear + 1, label: 'January' },
                        { month: 2, year: startYear + 1, label: 'February' },
                        { month: 3, year: startYear + 1, label: 'March' },
                      ]

                      const paidByMonth: Record<string, number> = {}
                      for (const p of schedulePayments) {
                        if (!p.date) continue
                        const d = new Date(`${p.date}T00:00:00`)
                        const key = `${d.getMonth() + 1}-${d.getFullYear()}`
                        paidByMonth[key] = (paidByMonth[key] ?? 0) + Math.abs(p.amount)
                      }

                      const evenDue = totalPayable > 0 ? totalPayable / schoolMonths.length : 0
                      periods = schoolMonths.map((sm, index) => ({
                        key: `${sm.month}-${sm.year}`,
                        label: `${sm.label} ${sm.year}`,
                        monthLabel: `${sm.label.slice(0, 3)} ${sm.year}`,
                        due: evenDue,
                        paid: paidByMonth[`${sm.month}-${sm.year}`] ?? 0,
                        monthOffset: index,
                      }))
                    }

                    // Balance carried from previous years sits outside the plan split but is part
                    // of Total Payable, so it leads the schedule rather than disappearing.
                    const leadingRows: Array<{
                      key: string
                      label: string
                      sublabel?: string
                      due: number
                      paid: number
                      // Neither of these leading rows is a plan period, so neither carries a
                      // server-stated outstanding figure or rolls forward. Declared so they
                      // share a shape with the periods they are spread alongside.
                      outstanding?: number
                      carried?: boolean
                    }> =
                      Math.abs(balanceForward) > 0.01
                        ? [
                            {
                              key: 'balance-forward',
                              label: 'Balance forward',
                              sublabel: 'From previous academic years',
                              due: balanceForward,
                              paid: 0,
                            },
                          ]
                        : []

                    // On a net-of-downpayment plan the money paid before the schedule started is
                    // not inside any period — it lowered them all. Showing it as a settled row
                    // keeps Cumulative Due climbing to Total Payable and stops the collection
                    // from looking unapplied.
                    const downpayment = ledger?.downpayment?.amount ?? 0
                    if (downpayment > 0.01) {
                      const boundary = ledger?.downpayment?.boundary
                      leadingRows.push({
                        key: 'downpayment',
                        label: 'Downpayment',
                        sublabel: boundary
                          ? `Received before ${new Date(`${boundary}T00:00:00`).toLocaleDateString('en-PH', {
                              month: 'short',
                              day: 'numeric',
                              year: 'numeric',
                            })}`
                          : 'Received before the schedule started',
                        due: downpayment,
                        paid: downpayment,
                      })
                    }

                    const buildRows = (
                      base: Array<{
                        key: string
                        label: string
                        sublabel?: string
                        due: number
                        paid: number
                        outstanding?: number
                        carried?: boolean
                      }>
                    ) => {
                      let cumulativeDue = 0
                      let cumulativePaid = 0
                      let cumulativeOwed = 0
                      return [...leadingRows, ...base].map((r) => {
                        cumulativeDue += r.due
                        cumulativePaid += r.paid
                        // On a fixed plan money settles the earliest periods first, so what is
                        // left through this period is simply what was billed less what came in.
                        // On a recalculated plan it is the sum of what each period still owes:
                        // a surplus has already been spent lowering the periods ahead, and a
                        // carried period owes nothing because they now carry it.
                        cumulativeOwed += r.outstanding ?? Math.max(r.due - r.paid, 0)
                        return {
                          ...r,
                          cumulativeDue,
                          cumulativePaid,
                          remaining: isRecalculated
                            ? cumulativeOwed
                            : Math.max(cumulativeDue - cumulativePaid, 0),
                        }
                      })
                    }

                    // Anything collected beyond the schedule (overpayment, or money against a
                    // balance forward the plan does not model) is called out instead of silently
                    // making the columns disagree with the entries view. A downpayment is
                    // already accounted for by its leading row, and cash-basis collections are
                    // owed elsewhere, so neither is "unapplied".
                    const unapplied = Math.max(
                      (totals?.payments ?? 0) -
                        cashPaid -
                        [...leadingRows, ...periods].reduce((s, p) => s + p.paid, 0),
                      0
                    )

                    const rows = buildRows(periods)
                    const totalDue = rows.reduce((s, r) => s + r.due, 0)
                    const totalPaid = rows.reduce((s, r) => s + r.paid, 0)
                    // Billed less collected is only the balance on a fixed plan. On a
                    // recalculated one an opened period keeps the figure it printed even once
                    // it is settled, while the payment that settled it has already been netted
                    // out of the periods after it — so subtracting it again understates what is
                    // left. The last row's Remaining is that running sum of what each period
                    // still owes, which is the balance.
                    const totalRemaining = isRecalculated
                      ? rows[rows.length - 1]?.remaining ?? 0
                      : Math.max(totalDue - totalPaid - unapplied, 0)

                    // Amount Due sums what each month printed when it opened, which on a
                    // recalculated plan is not a column of debts: a payment against a month
                    // already open lowered the months after it rather than that month's own
                    // figure, and a carried month's shortfall is billed again on the months
                    // behind it. Both leave the column above the balance, so the gap is stated
                    // rather than left for a reader to find by subtracting.
                    const billedNotOwed = Math.max(totalDue - totalRemaining, 0)
                    const rebilledFromCarried = rows.reduce(
                      (s, r) => (r.carried ? s + Math.max(r.due - r.paid, 0) : s),
                      0
                    )
                    const collectedInBilled = Math.max(billedNotOwed - rebilledFromCarried, 0)
                    const billedNotOwedNote = [
                      collectedInBilled > 0.01
                        ? `${formatCurrency(collectedInBilled)} already collected`
                        : null,
                      rebilledFromCarried > 0.01
                        ? `${formatCurrency(rebilledFromCarried)} billed again later`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')

                    return (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-600">
                          <span>Total Payable: <strong className="text-gray-900">{formatCurrency(totalPayable)}</strong></span>
                          {planInstallments.length > 0 ? (
                            <span>
                              Plan: <strong className="text-gray-900">{plan?.name ?? 'Assigned plan'}</strong>{' '}
                              ({planInstallments.length} installment{planInstallments.length === 1 ? '' : 's'})
                            </span>
                          ) : (
                            <span className="text-amber-600">
                              No payment plan assigned — showing an even 10-month split.
                            </span>
                          )}
                          {unapplied > 0.01 && (
                            <span>Unapplied payments: <strong className="text-gray-900">{formatCurrency(unapplied)}</strong></span>
                          )}
                        </div>
                        {isRecalculated && (
                          <div className="rounded-lg border border-violet-100 bg-violet-50/60 px-4 py-3 text-sm text-violet-900">
                            This plan is <strong>recalculated each period</strong>: when a month
                            opens, the balance still owed is divided across the months left, and
                            that figure is fixed for the month. So paying more than a month asked
                            lowers the months after it instead of settling them, and a month that
                            closed short is re-divided into the months that follow — marked{' '}
                            <strong>Carried</strong>, owing nothing itself.
                            <span className="block mt-1">
                              The two cumulative columns are plain running totals of what was
                              billed and what came in, so on this kind of plan neither has to land
                              on Total Payable — a carried month's amount is billed again in the
                              months after it. <strong>Remaining</strong> is the figure to read:
                              what every month still owes, added up, ending at the current balance.
                            </span>
                          </div>
                        )}
                        {cashCharges > 0.01 && (
                          <div className="rounded-lg border border-emerald-100 bg-emerald-50/60 px-4 py-3 text-sm text-emerald-900">
                            <strong>{formatCurrency(cashCharges)}</strong> in cash-basis fees is
                            collected outside this schedule
                            {cashPaid > 0.01 && <> — {formatCurrency(cashPaid)} already received</>}.
                            See the <strong>Fees</strong> tab for the per-fee balance.
                          </div>
                        )}
                        <div className="overflow-x-auto rounded-lg border border-gray-200">
                          <table className="min-w-full divide-y divide-gray-200">
                            <thead className="bg-gray-50">
                              <tr>
                                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Period</th>
                                <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Amount Due</th>
                                <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Paid</th>
                                <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Cumulative Due</th>
                                <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Cumulative Paid</th>
                                <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Remaining</th>
                                <th className="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase">Status</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-200 bg-white">
                              {rows.map((r) => {
                                // A recalculated period stands on its own — being square
                                // cumulatively says nothing about whether it was settled.
                                const isFullyPaid = isRecalculated
                                  ? (r.outstanding ?? Math.max(r.due - r.paid, 0)) <= 0.01 && !r.carried
                                  : r.cumulativePaid >= r.cumulativeDue - 0.01
                                return (
                                  <tr key={r.key} className="hover:bg-gray-50/50">
                                    <td className="px-4 py-3 text-sm font-medium text-gray-900">
                                      {r.label}
                                      {r.sublabel && (
                                        <span className="block text-xs font-normal text-gray-500">{r.sublabel}</span>
                                      )}
                                    </td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(r.due)}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(r.paid)}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-600 tabular-nums">{formatCurrency(r.cumulativeDue)}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-600 tabular-nums">{formatCurrency(r.cumulativePaid)}</td>
                                    <td className="px-4 py-3 text-sm text-right font-medium tabular-nums text-gray-900">{formatCurrency(r.remaining)}</td>
                                    <td className="px-4 py-3 text-center">
                                      <span
                                        className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                                          isFullyPaid
                                            ? 'bg-green-100 text-green-700'
                                            : r.carried
                                              ? 'bg-gray-100 text-gray-500'
                                              : r.paid > 0
                                                ? 'bg-yellow-100 text-yellow-700'
                                                : 'bg-gray-100 text-gray-500'
                                        }`}
                                        title={
                                          r.carried
                                            ? 'Closed unpaid — what it did not collect was re-divided into the installments after it, so it is not collected again here.'
                                            : undefined
                                        }
                                      >
                                        {isFullyPaid
                                          ? 'Paid'
                                          : r.carried
                                            ? 'Carried'
                                            : r.paid > 0
                                              ? 'Partial'
                                              : 'Unpaid'}
                                      </span>
                                    </td>
                                  </tr>
                                )
                              })}
                            </tbody>
                            <tfoot className="bg-gray-50">
                              <tr className="font-semibold">
                                <td className="px-4 py-3 text-sm text-gray-900">Total</td>
                                <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">
                                  {formatCurrency(totalDue)}
                                  {isRecalculated && billedNotOwedNote && (
                                    <span className="block text-xs font-normal text-gray-500 whitespace-nowrap">
                                      {billedNotOwedNote}
                                    </span>
                                  )}
                                </td>
                                <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">
                                  {formatCurrency(totalPaid)}
                                </td>
                                <td colSpan={2} />
                                <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">
                                  {formatCurrency(totalRemaining)}
                                </td>
                                <td />
                              </tr>
                            </tfoot>
                          </table>
                        </div>
                      </div>
                    )
                  })()}

                  {ledgerViewMode === 'fees' && (() => {
                    const ledger = ledgerQuery.data?.data
                    const breakdown = ledger?.fee_breakdown ?? []

                    // Grouped by how each fee is collected, because that is what decides
                    // where the cashier goes for it: the schedule, or cash on its own.
                    const scheduled = breakdown.filter(
                      (fee) => (fee.billing_type ?? 'installment') === 'installment'
                    )
                    const cashBased = breakdown.filter(
                      (fee) => (fee.billing_type ?? 'installment') === 'cash'
                    )

                    const sum = (rows: typeof breakdown, key: 'charge' | 'discount' | 'paid' | 'outstanding') =>
                      rows.reduce((total, fee) => total + Number(fee[key] ?? 0), 0)

                    const groups = [
                      {
                        key: 'installment',
                        title: 'Payment Plan Fees',
                        blurb:
                          'Charged into the payable the plan divides — collected through the Payment Schedule.',
                        rows: scheduled,
                        accent: 'text-indigo-700',
                      },
                      {
                        key: 'cash',
                        title: 'Cash Basis Fees',
                        blurb:
                          'Collected on their own, outside the schedule. Each one is due in full.',
                        rows: cashBased,
                        accent: 'text-emerald-700',
                      },
                    ].filter((group) => group.rows.length > 0)

                    if (ledgerQuery.isLoading) {
                      return <p className="text-gray-500">Loading fees...</p>
                    }

                    if (!breakdown.length) {
                      return (
                        <p className="rounded-lg border border-gray-200 bg-white px-4 py-8 text-center text-gray-500">
                          No fees charged for this academic year.
                        </p>
                      )
                    }

                    return (
                      <div className="space-y-6">
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                          {[
                            { label: 'Charged', value: sum(breakdown, 'charge') },
                            { label: 'Discounts', value: sum(breakdown, 'discount') },
                            { label: 'Paid', value: sum(breakdown, 'paid') },
                            { label: 'Outstanding', value: sum(breakdown, 'outstanding') },
                          ].map((tile, index) => (
                            <div
                              key={tile.label}
                              className={`rounded-lg border p-4 ${
                                index === 3
                                  ? 'border-primary-100 bg-primary-50'
                                  : 'border-gray-200 bg-gray-50'
                              }`}
                            >
                              <p className="text-sm text-gray-500">{tile.label}</p>
                              <p
                                className={`text-xl font-semibold tabular-nums ${
                                  index === 3 ? 'text-primary-900' : 'text-gray-900'
                                }`}
                              >
                                {formatCurrency(tile.value)}
                              </p>
                            </div>
                          ))}
                        </div>

                        {groups.map((group) => (
                          <div key={group.key}>
                            <div className="mb-2">
                              <h4 className={`text-sm font-semibold ${group.accent}`}>
                                {group.title}
                              </h4>
                              <p className="text-xs text-gray-500">{group.blurb}</p>
                            </div>
                            <div className="overflow-x-auto rounded-lg border border-gray-200">
                              <table className="min-w-full divide-y divide-gray-200">
                                <thead className="bg-gray-50">
                                  <tr>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Fee</th>
                                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Charged</th>
                                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Discount</th>
                                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Paid</th>
                                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Outstanding</th>
                                    <th className="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase">Status</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-200 bg-white">
                                  {group.rows.map((fee) => {
                                    const outstanding = Number(fee.outstanding ?? 0)
                                    const paid = Number(fee.paid ?? 0)
                                    const generalApplied = Number(fee.general_applied ?? 0)
                                    const isSettled = outstanding <= 0.01
                                    const isLateFee = fee.source === 'late_fee'

                                    return (
                                      <tr
                                        key={fee.fee_id}
                                        className={isLateFee ? 'bg-red-50/40' : 'hover:bg-gray-50/50'}
                                      >
                                        <td className="px-4 py-3 text-sm font-medium text-gray-900">
                                          {fee.fee_name}
                                          <span className="ml-2 inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-gray-600">
                                            {fee.is_additional ? 'Additional' : 'Standard'}
                                          </span>
                                          {isLateFee && (
                                            <span
                                              className="ml-1.5 inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-red-700"
                                              title="Charged automatically for an overdue installment"
                                            >
                                              Late fee
                                            </span>
                                          )}
                                          {isLateFee && fee.installment_sequence && (
                                            <span className="block text-xs font-normal text-gray-500">
                                              Collected with installment {fee.installment_sequence}
                                            </span>
                                          )}
                                        </td>
                                        <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(Number(fee.charge ?? 0))}</td>
                                        <td className="px-4 py-3 text-sm text-right text-gray-600 tabular-nums">{formatCurrency(Number(fee.discount ?? 0))}</td>
                                        <td className="px-4 py-3 text-sm text-right text-gray-600 tabular-nums">
                                          {formatCurrency(paid)}
                                          {generalApplied > 0.01 && (
                                            <span
                                              className="block text-xs font-normal text-gray-400"
                                              title="Collected as General / Other and shared across the fees that still owed"
                                            >
                                              incl. {formatCurrency(generalApplied)} general
                                            </span>
                                          )}
                                        </td>
                                        <td className="px-4 py-3 text-sm text-right font-medium text-gray-900 tabular-nums">{formatCurrency(outstanding)}</td>
                                        <td className="px-4 py-3 text-center">
                                          <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                                            isSettled
                                              ? 'bg-green-100 text-green-700'
                                              : paid > 0
                                                ? 'bg-yellow-100 text-yellow-700'
                                                : 'bg-gray-100 text-gray-500'
                                          }`}>
                                            {isSettled ? 'Paid' : paid > 0 ? 'Partial' : 'Unpaid'}
                                          </span>
                                        </td>
                                      </tr>
                                    )
                                  })}
                                </tbody>
                                <tfoot className="bg-gray-50">
                                  <tr className="font-semibold">
                                    <td className="px-4 py-3 text-sm text-gray-900">Subtotal</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(sum(group.rows, 'charge'))}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(sum(group.rows, 'discount'))}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(sum(group.rows, 'paid'))}</td>
                                    <td className="px-4 py-3 text-sm text-right text-gray-900 tabular-nums">{formatCurrency(sum(group.rows, 'outstanding'))}</td>
                                    <td />
                                  </tr>
                                </tfoot>
                              </table>
                            </div>
                          </div>
                        ))}

                        {Number(ledger?.unallocated_payments ?? 0) > 0.01 && (
                          <p className="text-xs text-gray-500">
                            {formatCurrency(Number(ledger?.unallocated_payments))} was collected
                            without being allocated to a specific fee, so it is not shown against
                            any line above.
                          </p>
                        )}
                      </div>
                    )
                  })()}
                </div>
              </>
            )}

            {!selectedLedgerStudent && (
              <p className="text-sm text-gray-500">Select a student above to view their ledger.</p>
            )}
          </div>
        </div>
      )}
      {view === 'collections' && (
        <CollectionsView
          academicYearOptions={academicYearOptions}
          defaultAcademicYear={defaultAcademicYear}
        />
      )}

      {view === 'discounts' && (
        <DiscountsView
          academicYearOptions={academicYearOptions}
          defaultAcademicYear={defaultAcademicYear}
          gradeLevelOptions={gradeLevelOptions}
          fees={fees}
        />
      )}

      {view === 'student-fees' && <StudentFeesView />}

      {view === 'default-discounts' && <DefaultDiscountsView />}

      {view === 'sibling-discounts' && <SiblingDiscountsView />}

      {view === 'receipt-builder' && <ReceiptBuilderView />}

      {/* Gated on the ability as well as the route, for the same reason as Data
          Clearing below: a hand-typed URL should render nothing, not the run button. */}
      {view === 'fee-naming' && canNameFees && (
        <FeeNamingView
          academicYearOptions={academicYearOptions}
          defaultAcademicYear={defaultAcademicYear}
        />
      )}

      {view === 'fee-naming' && !canNameFees && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm">
          <p className="text-gray-600">
            Your role is not allowed to rename General / Other collections.
          </p>
        </div>
      )}

      {/* Gated on the ability as well as the route, so a URL typed by hand by a
          role without it renders nothing rather than the delete form. */}
      {view === 'data-clearing' && canClearFinanceData && (
        <DataClearingView
          academicYearOptions={academicYearOptions}
          defaultAcademicYear={defaultAcademicYear}
        />
      )}

      {view === 'data-clearing' && !canClearFinanceData && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm">
          <p className="text-gray-600">
            Your role is not allowed to clear finance data.
          </p>
        </div>
      )}

      {view === 'receipt-approvals' && <ReceiptApprovalsView />}

      {view === 'void-requests' && canRequestVoid && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-gray-900">Payment Void Requests</h2>
              <p className="text-sm text-gray-500">
                {isVoidApprover
                  ? 'Review and approve or disapprove submitted void requests.'
                  : 'Track the status of payment void requests you have submitted.'}
              </p>
            </div>
            <div className="flex rounded-lg border border-gray-200 overflow-hidden">
              {(['pending', 'approved', 'disapproved'] as PaymentVoidStatus[]).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setVoidStatusFilter(status)}
                  className={`px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
                    voidStatusFilter === status
                      ? 'bg-primary-600 text-white'
                      : 'bg-white text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-gray-200">
            <table className="min-w-full divide-y divide-gray-200">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Receipt</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Student</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Amount</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Reason</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Requested By</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                  {isVoidApprover && (
                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Action</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 bg-white">
                {voidRequestsQuery.isLoading && (
                  <tr>
                    <td colSpan={isVoidApprover ? 7 : 6} className="px-4 py-8 text-center text-gray-500">
                      Loading void requests...
                    </td>
                  </tr>
                )}
                {!voidRequestsQuery.isLoading &&
                  voidRequestsQuery.data?.data?.map((req) => {
                    const studentName = req.student
                      ? `${req.student.first_name} ${req.student.last_name}`
                      : '—'
                    const requesterName = req.requester
                      ? `${req.requester.first_name} ${req.requester.last_name}`
                      : '—'
                    return (
                      <tr key={req.id}>
                        <td className="px-4 py-3 text-sm font-mono text-gray-700">{req.receipt_number}</td>
                        <td className="px-4 py-3 text-sm text-gray-700">{studentName}</td>
                        <td className="px-4 py-3 text-sm text-right tabular-nums text-gray-900">
                          ₱ {Number(req.amount).toLocaleString('en-PH', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-600 max-w-xs">
                          <span title={req.request_note}>{req.request_note}</span>
                          {req.review_note && (
                            <span className="block text-xs text-gray-400 mt-1">
                              Review: {req.review_note}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-600">{requesterName}</td>
                        <td className="px-4 py-3 text-sm">
                          <span
                            className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold capitalize ${
                              req.status === 'approved'
                                ? 'bg-green-100 text-green-700'
                                : req.status === 'disapproved'
                                ? 'bg-red-100 text-red-700'
                                : 'bg-amber-100 text-amber-700'
                            }`}
                          >
                            {req.status}
                          </span>
                        </td>
                        {isVoidApprover && (
                          <td className="px-4 py-3 text-sm text-right whitespace-nowrap">
                            {req.status === 'pending' ? (
                              <div className="flex justify-end gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  onClick={() => approveVoidMutation.mutate(req.id)}
                                  loading={approveVoidMutation.isPending}
                                  className="bg-green-600 hover:bg-green-700 text-white"
                                >
                                  Approve
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => {
                                    setDisapproveTarget(req.id)
                                    setDisapproveNote('')
                                  }}
                                >
                                  Disapprove
                                </Button>
                              </div>
                            ) : (
                              <span className="text-gray-300">—</span>
                            )}
                          </td>
                        )}
                      </tr>
                    )
                  })}
                {!voidRequestsQuery.isLoading && !voidRequestsQuery.data?.data?.length && (
                  <tr>
                    <td colSpan={isVoidApprover ? 7 : 6} className="px-4 py-8 text-center text-gray-500">
                      No {voidStatusFilter} void requests.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Notice of account scope picker (from the ledger) */}
      {showNoaOptions && selectedLedgerStudent && ledgerNoaQuery.data?.data && (
        <NoticeOfAccountModal
          data={ledgerNoaQuery.data.data}
          academicYear={ledgerAcademicYear}
          institutionName={institution?.title}
          institutionAddress={institution?.address}
          logoUrl={schoolLogoUrl}
          onClose={() => setShowNoaOptions(false)}
        />
      )}

      {/* Billing statement (from the ledger) */}
      {showBillingStatement && selectedLedgerStudent && ledgerNoaQuery.data?.data && (
        <BillingStatementModal
          data={ledgerNoaQuery.data.data}
          institutionName={institution?.title}
          institutionAddress={institution?.address}
          logoUrl={schoolLogoUrl}
          defaultPreparedBy={user ? `${user.first_name} ${user.last_name}`.trim() : undefined}
          onClose={() => setShowBillingStatement(false)}
        />
      )}

      {/* Void request modal (from the ledger) */}
      {voidEntry && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-white shadow-xl">
            <form onSubmit={handleVoidSubmit}>
              <div className="px-5 py-4 border-b border-gray-100">
                <h3 className="text-base font-semibold text-gray-900">Void Payment</h3>
                <p className="text-sm text-gray-500 mt-1">
                  {voidsImmediately
                    ? 'This will void the payment immediately. A note is required.'
                    : 'This submits a void request to the approval queue. A note is required.'}
                </p>
                <p className="text-sm text-gray-500 mt-1">
                  The OR number and reference number on this receipt may be entered again on the
                  corrected payment.
                </p>
              </div>
              <div className="px-5 py-4 space-y-3">
                <div className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-700">
                  <div className="flex justify-between">
                    <span className="text-gray-500">Receipt</span>
                    <span className="font-mono">{voidEntry.receipt_number}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Amount</span>
                    <span className="tabular-nums">
                      ₱ {Math.abs(Number(voidEntry.amount)).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </span>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">
                    Reason / Note <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    value={voidNote}
                    onChange={(e) => setVoidNote(e.target.value)}
                    rows={3}
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-primary-500 focus:ring-primary-500"
                    placeholder="e.g. Duplicate entry, wrong amount, payment reversed"
                  />
                </div>
              </div>
              <div className="px-5 py-4 border-t border-gray-100 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setVoidEntry(null)
                    setVoidNote('')
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  loading={createVoidMutation.isPending}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  {voidsImmediately ? 'Void Payment' : 'Submit Request'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Void discount modal (from the ledger) */}
      {voidDiscountEntry && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-white shadow-xl">
            <form onSubmit={handleVoidDiscountSubmit}>
              <div className="px-5 py-4 border-b border-gray-100">
                <h3 className="text-base font-semibold text-gray-900">Void Discount</h3>
                <p className="text-sm text-gray-500 mt-1">
                  This will void the discount immediately and add it back to the balance. The entry
                  stays on the ledger for audit. A note is required.
                </p>
                {voidDiscountEntry.discount_scope === 'grade_level' && (
                  <p className="text-sm text-amber-600 mt-1">
                    This is a grade-level discount. Voiding it here affects this student only — it
                    stays active for the rest of the grade.
                  </p>
                )}
              </div>
              <div className="px-5 py-4 space-y-3">
                <div className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-700">
                  <div className="flex justify-between gap-3">
                    <span className="text-gray-500">Discount</span>
                    <span className="text-right">{voidDiscountEntry.description}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Amount</span>
                    <span className="tabular-nums">
                      ₱ {Math.abs(Number(voidDiscountEntry.amount)).toLocaleString('en-PH', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </span>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">
                    Reason / Note <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    value={voidDiscountNote}
                    onChange={(e) => setVoidDiscountNote(e.target.value)}
                    rows={3}
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-primary-500 focus:ring-primary-500"
                    placeholder="e.g. Applied in error, wrong amount, not eligible"
                  />
                </div>
              </div>
              <div className="px-5 py-4 border-t border-gray-100 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setVoidDiscountEntry(null)
                    setVoidDiscountNote('')
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  loading={voidDiscountMutation.isPending || voidGradeDiscountMutation.isPending}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  Void Discount
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Disapprove modal */}
      {disapproveTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-white shadow-xl">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (!disapproveNote.trim()) {
                  toast.error('A reason is required to disapprove.')
                  return
                }
                disapproveVoidMutation.mutate({ id: disapproveTarget, review_note: disapproveNote.trim() })
              }}
            >
              <div className="px-5 py-4 border-b border-gray-100">
                <h3 className="text-base font-semibold text-gray-900">Disapprove Void Request</h3>
                <p className="text-sm text-gray-500 mt-1">
                  The payment will remain active. Provide a reason for the requester.
                </p>
              </div>
              <div className="px-5 py-4">
                <label className="block text-sm font-medium text-gray-700 mb-1.5">
                  Reason <span className="text-red-500">*</span>
                </label>
                <textarea
                  value={disapproveNote}
                  onChange={(e) => setDisapproveNote(e.target.value)}
                  rows={3}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-primary-500 focus:ring-primary-500"
                  placeholder="e.g. Payment is valid, please verify with the receipt"
                />
              </div>
              <div className="px-5 py-4 border-t border-gray-100 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setDisapproveTarget(null)
                    setDisapproveNote('')
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  loading={disapproveVoidMutation.isPending}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  Disapprove
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </motion.div>
  )
}

export default Finance
