import './style.css';
import axios from 'axios';

type Role = 'admin' | 'customs-officer' | 'inspector' | 'port' | 'accountant';

type ShipmentStatus = 'قيد المراجعة' | 'تم التخليص';
type ManifestStatus = 'معتمد' | 'قيد المراجعة' | 'إفراج جزئي' | 'تم الإفراج النهائي';
type InspectionResult = 'سليم' | 'مرفوض' | 'يحتاج فحص' | 'في انتظار المعاينة' | 'قيد المعاينة';

interface SessionUser {
  username: string;
  name: string;
  role: Role;
}
interface LoginResponse {
  message: string;
  access_token: string;
  token_type: string;
  username: string;
  role: string;
}

function mapBackendRole(role: string): Role | null {
  const roles: Record<string, Role> = {
    Admin: 'admin',
    CustomsOfficer: 'customs-officer',
    Inspector: 'inspector',
    Port: 'port',
    Accountant: 'accountant'
  };

  return roles[role] ?? null;
}

// الاتصال المركزي بالـ Backend
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? 'https://smartport-api-gateway.onrender.com' : 'http://localhost:8080')).replace(/\/$/, '');
const api = axios.create({
  baseURL: API_BASE_URL,
  // Long enough for a sleeping free-plan server to wake up (about a minute).
  timeout: 120000,
  headers: { Accept: 'application/json' }
});

// إرسال التوكن تلقائياً مع الطلبات
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('auth_token');
  if (token) {
    // AxiosHeaders.set is reliable for both plain-object and AxiosHeaders configs.
    if (typeof (config.headers as any)?.set === 'function') {
      (config.headers as any).set('Authorization', `Bearer ${token}`);
    } else {
      (config.headers as any) = { ...(config.headers as any || {}), Authorization: `Bearer ${token}` };
    }
  }
  return config;
});

// Attachment links point at the API and need the token, so fetch them instead of navigating.
document.addEventListener('click', async (event) => {
  const link = (event.target as HTMLElement).closest?.('a[href]');
  const path = link?.getAttribute('href') || '';
  if (!/^\/(customs\/permits\/files|inspection-files|finance-uploads)\//.test(path)) return;
  event.preventDefault();
  const tab = window.open('', '_blank'); // opened before the await so it is not blocked as a popup
  try {
    const response = await api.get(path, { responseType: 'blob' });
    const url = URL.createObjectURL(response.data);
    if (tab) tab.location.href = url; else window.location.href = url;
  } catch {
    tab?.close();
    alert('تعذر فتح المرفق.');
  }
});

// Do not erase the browser session on arbitrary API 401 responses; the controlled refresh flow handles expiry.

function requireAuthHeaders(): Record<string, string> {
  const token = localStorage.getItem('auth_token');
  if (!token) throw new Error('انتهت جلسة الدخول أو لم يتم تحميل رمز المصادقة. سجّلي الدخول مجدداً ثم أعيدي المحاولة.');
  return { Authorization: `Bearer ${token}` };
}

// سجل نشاط المستخدمين
interface ActivityLog {
  id: string;
  username: string;
  name: string;
  action: string;
  details: string;
  date: string;
}

const ActivityLogs: ActivityLog[] = [];

// استرجاع سجل النشاط المحفوظ
const savedActivityLogs = localStorage.getItem('smartport_activity_logs');

if (savedActivityLogs) {
  try {
    ActivityLogs.push(...JSON.parse(savedActivityLogs));
  } catch {
    console.error('تعذر تحميل سجل النشاط');
  }
}

// دالة تسجيل نشاط المستخدم
function logActivity(action: string, details: string) {
  const user = getUser();

  if (!user) return;

  const newLog: ActivityLog = {
    id: `ACT-${Date.now()}`,
    username: user.username,
    name: user.name,
    action,
    details,
    date: new Date().toISOString()
  };

  ActivityLogs.unshift(newLog);

  localStorage.setItem(
    'smartport_activity_logs',
    JSON.stringify(ActivityLogs)
  );
  const token = localStorage.getItem('auth_token');
  if (token) {
    void api.post('/reports/activity-logs', newLog, { headers: { Authorization: `Bearer ${token}` } }).then(() => { backendActivityLogs.unshift(newLog); if (window.location.pathname === '/activity-logs') router(); }).catch(error => console.warn('Activity log sync failed:', error));
  }
}

interface ManifestItem {
  id: string;
  vessel: string;
  voyage: string;
  agent: string;
  eta: string;
  receptionPort: string;
  submittedAt: string;
  status: ManifestStatus;
}

interface Shipment {
  id: string;
  date: string;
  status: ShipmentStatus;
}

interface Inspection {
  id: string;
  shipmentId: string;
  manifestId: string;
  inspector: string;
  inspectionDate: string;
  inspectionType: string;
  result: InspectionResult;
  notes: string;
  certificateNumber: string;
  attachments?: any[];
}

type PermitStatus =
  | 'لم يُطلب'
  | 'قيد المراجعة'
  | 'تمت الموافقة'
  | 'مرفوض'
  | 'منتهي الصلاحية';

interface Permit {
  id: string;
  manifestId: string;
  shipmentId?: string;
  goodsDescription: string;
  permitType: string;
  authority: string;
  permitNumber: string;
  issueDate: string;
  expiryDate: string;
  attachmentCount?: number;
  attachments?: any[];
  status: PermitStatus;
}

interface CustomsAssessment {
  id: string;
  manifestId: string;
  shipmentId?: string;
  goodsDescription: string;
  hsCode: string;
  quantity: number;
  goodsValue: number;
  currency: string;
  customsValue: number;
  dutyRate: number;
  tariffGroupLabel: string;
  customsDuty: number;
  assessmentDate: string;
  status: 'قيد المراجعة' | 'تم التقييم';
}

interface ExitPermit {
  id: string;
  manifestId: string;
  shipmentId?: string;
  issueDate: string;
  status: 'صادر';
}

let ExitPermits: ExitPermit[] = [];
const PERMISSIONS: Record<Role, string[]> = {
  admin:
   ['/users', '/activity-logs', '/profile'],

  'customs-officer': [
    '/',
    '/customs-permits', '/customs-assessment', '/customs-assessment-register', '/customs-accounts', '/general-review', '/shipment-archive',
    '/reports',
    '/notifications', '/profile'
  ],

  inspector: [
    '/inspection', '/inspection-register',
    '/reports',
    '/notifications', '/profile'
  ],

  accountant: ['/accounts', '/profile'],

  port: [
    '/port', '/shipment-archive',
    '/manifest', '/manifest-register', '/shipment', '/voyages',
    '/reports',
    '/notifications', '/profile'
  ]
};
interface BackendUser {
  id: number;
  username: string;
  email: string;
  role: string;
  department?: string;
  is_active: boolean;
  is_primary_admin?: boolean;
  profile_image?: string | null;
}
let directoryUsers: BackendUser[] = [];
let backendUsers: BackendUser[] = [];
let operationalDataLoaded = false;
let operationalDataLoading = false;
let operationalLoadPromise: Promise<void> | null = null;
let operationalLoadFailures = 0;
let lastGoodRows: Record<string, unknown> = {};
let backendNotifications: Array<{id:string; recipient:string; message:string; channel?:string; status:string; is_read?:boolean; sender?:string; sender_department?:string; recipient_username?:string; recipient_department?:string; created_at?:string; subject?:string}> = [];
let unreadNotifications = 0;
let backendReports: Array<{id:string; report_title:string; generated_by:string; report_type:string; summary_data:string; manifest_id?:string; note?:string; created_at?:string; note_updated_by?:string; note_updated_at?:string}> = [];
let backendActivityLogs: ActivityLog[] = [];
let detailedShipments: any[] = [];
let permitStatusFilter: 'all' | 'تمت الموافقة' | 'قيد المراجعة' | 'مرفوض' = 'all';
let manifestStatusFilter: 'all' | 'معتمد' | 'قيد المراجعة' | 'إفراج جزئي' | 'تم الإفراج النهائي' = 'all';
let inspectionStatusFilter: 'all' | 'سليم' | 'مرفوض' | 'غير معاينة' | 'في انتظار المعاينة' | 'قيد المعاينة' | 'يحتاج فحص' = 'all';
let assessmentStatusFilter: 'all' | 'تم التقييم' | 'قيد المراجعة' = 'all';

const toArabicManifestStatus = (value: string): ManifestStatus =>
  ['Released', 'تم الإفراج النهائي'].includes(value) ? 'تم الإفراج النهائي' : ['PartiallyReleased', 'إفراج جزئي'].includes(value) ? 'إفراج جزئي' : ['Approved', 'Cleared', 'معتمد'].includes(value) ? 'معتمد' : 'قيد المراجعة';
const toArabicInspectionResult = (value: string): InspectionResult =>
  ['Passed', 'سليم'].includes(value) ? 'سليم' : ['Failed', 'مرفوض'].includes(value) ? 'مرفوض' : ['In Progress', 'قيد المعاينة'].includes(value) ? 'قيد المعاينة' : ['Pending', 'في انتظار المعاينة'].includes(value) ? 'في انتظار المعاينة' : 'يحتاج فحص';

function hasCertifiedInspectionForShipment(shipmentNumber: string, manifestId?: string): boolean {
  const shipment = detailedShipments.find((item:any) =>
    [item.shipment_number, item.id, item.shipment_id, item.cargo_id].some(value => String(value ?? '').trim() === String(shipmentNumber).trim())
  );
  const identifiers = new Set([shipmentNumber, shipment?.shipment_number, shipment?.id, shipment?.shipment_id, shipment?.cargo_id]
    .filter(value => value != null && String(value).trim()).map(value => String(value).trim()));
  return Inspections.some(item => {
    const record = (item as any);
    const matchesShipment = [record.shipmentId, record.shipment_number, record.cargo_id, record.shipment_id]
      .some(value => value != null && identifiers.has(String(value).trim()));
    const matchesManifest = !manifestId || !record.manifestId || String(record.manifestId).trim() === String(manifestId).trim();
    return matchesShipment && matchesManifest && item.result === 'سليم' && Boolean(String(item.certificateNumber || '').trim());
  });
}
const toArabicPermitStatus = (value: string): PermitStatus => ({
  Pending: 'قيد المراجعة', Approved: 'تمت الموافقة', Rejected: 'مرفوض',
  'قيد المراجعة': 'قيد المراجعة', 'تمت الموافقة': 'تمت الموافقة', مرفوض: 'مرفوض'
} as Record<string, PermitStatus>)[value] || 'قيد المراجعة';

async function loadOperationalData(): Promise<void> {
  if (getUser()?.role === 'accountant') { operationalDataLoaded = true; operationalLoadFailures = 0; return; }
  // Concurrent callers await the same refresh instead of silently returning stale data.
  if (operationalLoadPromise) return operationalLoadPromise;
  operationalLoadPromise = performOperationalDataLoad();
  try {
    await operationalLoadPromise;
  } finally {
    operationalLoadPromise = null;
  }
}

async function performOperationalDataLoad(): Promise<void> {
  operationalDataLoading = true;
  operationalLoadFailures = 0;
  const syncStatus = document.getElementById('data-sync-status');
  if (syncStatus) syncStatus.textContent = 'جاري تحديث البيانات...';
  const get = async <T,>(url: string): Promise<T> => {
    try { const response = await api.get<T>(url); lastGoodRows[url] = response.data; return response.data; }
    catch (error: any) { if (error?.response?.status !== 403) operationalLoadFailures += 1; // 403 = not this role's data
      console.error(`Failed to load ${url}`, error); return (lastGoodRows[url] ?? []) as T; }
  };
  try {
    const [cargoRows, inspectionRows, permitRows, assessmentRows, exitRows, notificationRows, reportRows, activityRows, shipmentRows, customsInvoiceRows] = await Promise.all([
      get<any[]>('/cargo/'),
      get<any[]>('/inspections/'),
      get<any[]>('/customs/permits'),
      get<any[]>('/customs/assessments'),
      get<any[]>('/customs/exit-permits'),
      get<any[]>('/notifications/'),
      get<any[]>('/reports/'),
      get<any[]>('/reports/activity-logs'),
      get<any[]>('/shipments/'),
      (getUser()?.role === 'customs-officer' || getUser()?.role === 'admin' ? get<any[]>('/customs-finance/invoices') : Promise.resolve([] as any[]))
    ]);
    (window as any).__customsPaidShipments = new Set((customsInvoiceRows || []).filter((x:any)=>x.status==='Paid' && Number(x.balance)===0).map((x:any)=>String(x.shipment_number)));
    detailedShipments = shipmentRows;
    Manifests = cargoRows.map((x: any) => ({
      id: String(x.tracking_number || x.id), vessel: x.vessel || '—',
      voyage: x.voyage || '—', agent: x.agent || '—', eta: x.eta || '', receptionPort: x.reception_port || x.destination || '—',
      submittedAt: x.submitted_at || '', status: toArabicManifestStatus(String(x.status || 'Pending'))
    }));
    Shipments = cargoRows.map((x: any) => ({ id: String(x.tracking_number || x.id), date: x.shipping_date || x.submitted_at || '', status: x.status === 'Cleared' ? 'تم التخليص' : 'قيد المراجعة' }));
    if (getUser()?.role === 'customs-officer') {
      const approvedIds = new Set(Manifests.filter(m => ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(m.status)).map(m => m.id));
      Manifests = Manifests.filter(m => approvedIds.has(m.id));
      detailedShipments = detailedShipments.filter((x:any) => approvedIds.has(String(x.manifest_id || '')));
    }
    Inspections = inspectionRows.map((x: any) => ({
      // Accept the canonical shipment_number and legacy cargo_id returned by
      // the inspection service, but never confuse a manifest id with a shipment id.
      id: String(x.id), shipmentId: String(x.shipment_number || x.cargo_id || ''), manifestId: String(x.manifest_id || ''),
      inspector: x.inspector_name || 'غير محدد', inspectionDate: x.inspection_date || '',
      inspectionType: x.inspection_type || 'معاينة عامة', result: toArabicInspectionResult(String(x.status || 'Pending')),
      notes: x.notes || '', certificateNumber: x.certificate_number || '', attachments: Array.isArray(x.attachments) ? x.attachments : []
    }));
    Permits = permitRows.map((x: any) => ({
      id: String(x.id), manifestId: String(x.manifest_id), shipmentId: (x.shipment_id || x.shipment_number || x.cargo_id) ? String(x.shipment_id || x.shipment_number || x.cargo_id) : undefined, goodsDescription: x.goods_description || '', rejectionReason: x.rejection_reason || '',
      permitType: x.permit_type || '', authority: x.authority || '', permitNumber: x.permit_number || '',
      issueDate: x.issue_date || '', expiryDate: x.expiry_date || '', attachments: Array.isArray(x.attachments) ? x.attachments : [], attachmentCount: Array.isArray(x.attachments) ? x.attachments.length : 0, status: toArabicPermitStatus(String(x.status || 'Pending'))
    }));
    CustomsAssessments = assessmentRows.map((x: any) => ({
      id: String(x.id), manifestId: String(x.manifest_id), shipmentId: (x.shipment_id || x.shipment_number || x.cargo_id) ? String(x.shipment_id || x.shipment_number || x.cargo_id) : undefined, goodsDescription: x.goods_description || '',
      hsCode: x.hs_code || '', quantity: Number(x.quantity || 0), goodsValue: Number(x.goods_value || 0),
      currency: x.currency || 'USD', customsValue: Number(x.customs_value || 0), dutyRate: Number(x.duty_rate || 0),
      tariffGroupLabel: x.tariff_group_label || 'سجل سابق', customsDuty: Number(x.customs_duty || 0), assessmentDate: x.assessment_date || '', status: 'تم التقييم'
    }));
    ExitPermits = exitRows.map((x: any) => ({ id: String(x.permit_number || x.id), manifestId: String(x.manifest_id || ''), shipmentId: String(x.shipment_number || ''), issueDate: String(x.issued_at || '').slice(0,10), status: 'صادر' }));
    backendNotifications = notificationRows;
    unreadNotifications = backendNotifications.filter(x => !x.is_read).length;
    backendReports = reportRows;
    backendActivityLogs = activityRows.map((x: any) => ({ id: String(x.id), username: x.username || '', name: x.name || x.username || '', action: x.action || '', details: x.details || '', date: x.date || '' }));
    operationalDataLoaded = true;
  } finally {
    operationalDataLoading = false;
    const status = document.getElementById('data-sync-status');
    if (status) status.innerHTML = operationalLoadFailures ? `تعذر تحديث ${operationalLoadFailures} مصدر/مصادر <button class="sync-retry" data-action="retry-data-load">إعادة</button>` : 'البيانات محدثة';
  }
}



async function loadUsersFromBackend(): Promise<void> {
  const tbody = document.getElementById('users-table-body');
  if (!tbody) return;
  try {
    const response = await api.get<BackendUser[]>('/auth/users');
    backendUsers = Array.isArray(response.data) ? response.data : [];
    renderBackendUsers(backendUsers);
  } catch (error) {
    console.error('Failed to load users:', error);
    tbody.innerHTML = '<tr><td colspan="6">تعذّر تحميل المستخدمين من الخادم.</td></tr>';
  }
}

function renderBackendUsers(users: BackendUser[]): void {
  const tbody = document.getElementById('users-table-body');
  const total = document.getElementById('users-total');
  if (!tbody) return;
  tbody.innerHTML = users.map(user => {
    const role = mapBackendRole(user.role);
    if (!role) return '';
    return `<tr>
      <td>${escapeHtml(user.email)}</td><td>${escapeHtml(user.username)}</td><td>${roleNames[role]}</td><td>${escapeHtml(user.department || 'غير محدد')}</td>
      <td><span class="status-pill">${user.is_active ? 'نشط' : 'معطّل'}</span></td>
      <td>
        ${user.is_primary_admin ? '<strong>حساب الأدمن الأساسي — محمي</strong>' : `<button class="secondary-btn" data-action="toggle-backend-user" data-user-id="${user.id}" data-username="${escapeHtml(user.username)}" data-is-active="${user.is_active}">${user.is_active ? 'تعطيل' : 'تفعيل'}</button> <button class="secondary-btn" data-action="edit-backend-user" data-user-id="${user.id}">تعديل البيانات</button> <button class="secondary-btn" data-action="delete-backend-user" data-user-id="${user.id}" data-username="${escapeHtml(user.username)}">حذف</button>`}
      </td></tr>`;
  }).join('') || '<tr><td colspan="6">لا يوجد مستخدمون مطابقون.</td></tr>';
  if (total) total.textContent = String(users.length);
}


let Manifests: ManifestItem[] = [];
let Shipments: Shipment[] = [];
let Inspections: Inspection[] = [];
let Permits: Permit[] = [];
let CustomsAssessments: CustomsAssessment[] = [];

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    };
    return entities[char];
  });

const statusClass = (status: string): string => {
  if (status === 'معتمد' || status === 'تم التخليص' || status === 'سليم') return 'status-success';
  if (status === 'يحتاج فحص') return 'status-danger';
  return 'status-pending';
};

function renderDashboard(user: SessionUser): string {
  const pendingShipments = Shipments.filter(
    item => item.status === 'قيد المراجعة'
  ).length;

  const clearedShipments = Shipments.filter(
    item => item.status === 'تم التخليص'
  ).length;

  const pendingManifests = Manifests.filter(
    item => item.status === 'قيد المراجعة'
  ).length;

  const approvedManifests = Manifests.filter(
    item => item.status === 'معتمد'
  ).length;

  const safeInspections = Inspections.filter(
    item => item.result === 'سليم'
  ).length;

  const pendingInspections = Inspections.filter(
    item => item.result === 'يحتاج فحص'
  ).length;

  const reviewRows = detailedShipments.map((shipment:any) => {
    const shipmentNumber = String(shipment.shipment_number || shipment.id);
    const manifestId = String(shipment.manifest_id || '');
    const manifest = Manifests.find(x => x.id === manifestId);
    const inspection = Inspections.find(x => x.shipmentId === shipmentNumber);
    const assessment = CustomsAssessments.find(x => x.shipmentId === shipmentNumber);
    const permits = Permits.filter(x => x.shipmentId === shipmentNumber && x.status !== 'مرفوض');
    const inspectionDone = hasCertifiedInspectionForShipment(shipmentNumber, manifestId);
    const assessmentDone = Boolean(assessment && assessment.status === 'تم التقييم');
    const permitsDone = permits.every(x => x.status === 'تمت الموافقة');
    const ready = ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(manifest?.status||'') && inspectionDone && assessmentDone && permitsDone;
    const customsPaid = Boolean((window as any).__customsPaidShipments?.has(shipmentNumber));
    const customsReleased = Boolean(shipment.final_release_number);
    return `<tr><td>${escapeHtml(shipmentNumber)}</td><td>${escapeHtml(manifestId)}</td><td>${manifest && ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(manifest.status) ? 'معتمد' : 'غير معتمد'}</td><td>${inspection ? `${escapeHtml(inspection.result)}${inspection.certificateNumber ? ` – ${escapeHtml(inspection.certificateNumber)}` : ''}` : 'لم تتم المعاينة'}</td><td>${assessment ? 'مكتمل' : 'لم يكتمل'}</td><td>${permits.length ? permits.map(x => escapeHtml(x.status)).join('، ') : 'لا توجد تصاريح مسجلة'}</td><td>${customsReleased ? escapeHtml(String(shipment.final_release_number)) : ready && customsPaid ? `<button class="status-btn" data-action="customs-final-release" data-shipment="${escapeHtml(shipmentNumber)}">إصدار الإفراج النهائي</button>` : ready ? 'بانتظار سداد الرسوم الجمركية' : 'الإجراءات غير مكتملة'}</td></tr>`;
  }).join('');

  const recentManifests = Manifests.slice(0, 5).map(item => `
    <tr>
      <td>${escapeHtml(item.id)}</td>
      <td>${escapeHtml(item.vessel)}</td>
      <td>${detailedShipments.filter((shipment:any) => String(shipment.manifest_id || '') === String(item.id)).reduce((sum:number,x:any)=>sum+Number(x.containers||0),0)}</td>
      <td>
        <span class="status-pill ${statusClass(item.status)}">
          ${item.status}
        </span>
      </td>
    </tr>
  `).join('');

  const recentInspections = Inspections.slice(0, 5).map(item => `
    <tr>
      <td>${escapeHtml(item.id)}</td>
      <td>${escapeHtml(item.shipmentId)}</td>
      <td>${escapeHtml(item.inspector)}</td>
      <td>${item.result}</td>
    </tr>
  `).join('');

  const eligibleWithoutPermit = detailedShipments.filter((shipment:any) => {
    const sid=String(shipment.shipment_number||shipment.id); const mid=String(shipment.manifest_id||'');
    const manifest=Manifests.find(m=>m.id===mid);
    const inspected=Inspections.some(i=>i.shipmentId===sid && i.result==='سليم');
    const hasPermit=Permits.some(p=>p.shipmentId===sid);
    return ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(manifest?.status||'') && inspected && !hasPermit;
  });
  const pendingPermitCount = Permits.filter(x=>x.status==='قيد المراجعة').length + eligibleWithoutPermit.length;
  const visiblePermits = permitStatusFilter === 'all' ? Permits : Permits.filter(item => item.status === permitStatusFilter);
  const actualPermitRows = visiblePermits.map((item) => `<tr><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.shipmentId || '—')} / ${escapeHtml(item.manifestId)}</td><td>${escapeHtml(item.goodsDescription)}</td><td>${escapeHtml(item.permitType)}</td><td>${escapeHtml(item.authority)}</td><td>${escapeHtml(item.permitNumber)}</td><td>${escapeHtml(item.issueDate || '—')}</td><td>${escapeHtml(item.expiryDate)}</td><td>${item.attachmentCount ? `تم رفع ${item.attachmentCount} ملف` : item.status === 'قيد المراجعة' ? `<button class="status-btn" data-action="retry-permit-upload" data-permit-id="${escapeHtml(item.id)}">رفع المستند</button>` : 'لم يُرفع'}</td><td><span class="status-pill ${statusClass(item.status)}">${escapeHtml(item.status)}</span></td><td>${item.status === 'مرفوض' ? escapeHtml((item as any).rejectionReason || 'لم يُسجل سبب الرفض') : '—'}</td></tr>`).join('');
  const virtualPendingRows = (permitStatusFilter === 'all' || permitStatusFilter === 'قيد المراجعة') ? eligibleWithoutPermit.map((shipment:any) => `<tr><td>لم يُسجل بعد</td><td>${escapeHtml(String(shipment.shipment_number||shipment.id))} / ${escapeHtml(String(shipment.manifest_id||''))}</td><td>${escapeHtml(String(shipment.goods_type||shipment.goods_description||''))}</td><td>لم يُرفع التصريح</td><td>—</td><td>—</td><td>—</td><td>—</td><td>لم يُرفع</td><td><span class="status-pill">قيد المراجعة</span></td><td>بانتظار رفع مستند الجهة المختصة</td></tr>`).join('') : '';
  const permitRows = (permitStatusFilter === 'all' || permitStatusFilter === 'قيد المراجعة') ? virtualPendingRows + actualPermitRows : actualPermitRows;

  return `
    <section class="dashboard-page">

      <div class="page-header">
        <div>
          <h2>لوحة إدارة الجمارك</h2>
          <p class="page-subtitle">
            مرحباً ${escapeHtml(user.name)}،
            إليك ملخص عمليات التخليص الجمركي.
          </p>
        </div>

        <span class="today-date">
          ${new Date().toLocaleDateString('ar', {
            year: 'numeric',
            month: 'long',
            day: 'numeric'
          })}
        </span>
      </div>

      <!-- Statistics -->

      <div class="stats-grid">

        <article class="stat-card">
          <span class="stat-icon">📦</span>
          <div>
            <p>إجمالي الشحنات</p>
            <strong>${Shipments.length}</strong>
          </div>
        </article>

        <article class="stat-card">
          <span class="stat-icon">📄</span>
          <div>
            <p>إجمالي المانيفست</p>
            <strong>${Manifests.length}</strong>
          </div>
        </article>

        <article class="stat-card">
          <span class="stat-icon">⏳</span>
          <div>
            <p>معاملات قيد المراجعة</p>
            <strong>${pendingShipments + pendingManifests + pendingInspections}</strong>
          </div>
        </article>

        <article class="stat-card">
          <span class="stat-icon">✅</span>
          <div>
            <p>معاينات تمت الموافقة عليها</p>
            <strong>${safeInspections}</strong>
          </div>
        </article>

      </div>

     
<!-- Customs Departments -->

<section class="card-box departments-section">

  <div class="panel-heading">
    <div>
      <h3>الإدارات والأقسام الجمركية</h3>
      <p class="page-subtitle">
        متابعة الإدارات حسب التسلسل الفعلي لإجراءات التخليص.
      </p>
    </div>
  </div>

  <div class="departments-grid">

    <!-- أولاً: إدارة التصاريح -->

    <a href="/customs-permits" data-link class="department-card">
      <div class="department-icon permits-icon">📋</div>
      <div class="department-content">
        <span class="department-order">01</span>
        <h3>إدارة التصاريح</h3>
        <p>
          تسجيل التصاريح ومطابقتها مع الجهات المختصة
          والتأكد من صلاحيتها.
        </p>
        <strong>${Permits.length} تصريح مسجل</strong>
      </div>
      <span class="department-arrow">←</span>
    </a>

    <!-- ثانياً: إدارة التعريفة -->

    <a href="/customs-assessment" data-link class="department-card">
      <div class="department-icon tariff-icon">💰</div>
      <div class="department-content">
        <span class="department-order">02</span>
        <h3>إدارة التعريفة والتقييم</h3>
        <p>
          تصنيف البضائع باستخدام HS Code وتحديد
          القيمة الجمركية وحساب الرسوم.
        </p>
        <strong>${CustomsAssessments.length} تقييم مسجل</strong>
      </div>
      <span class="department-arrow">←</span>
    </a>

    <a href="/customs-accounts" data-link class="department-card">
      <div class="department-icon tariff-icon">🧾</div>
      <div class="department-content"><span class="department-order">03</span><h3>الحسابات الجمركية</h3><p>إصدار فواتير الرسوم الجمركية وتحصيلها وإصدار الإيصالات قبل الإفراج النهائي.</p></div><span class="department-arrow">←</span>
    </a>

    <!-- رابعاً: الإدارة العامة -->

    <a href="/general-review" data-link class="department-card">
      <div class="department-icon general-icon">🏢</div>
      <div class="department-content">
        <span class="department-order">03</span>
        <h3>الإدارة العامة</h3>
        <p>
          مراجعة المستندات والتأكد من اكتمال الإجراءات
          وإصدار إذن الخروج.
        </p>
        <strong>${ExitPermits.length} إذن خروج صادر</strong>
      </div>
      <span class="department-arrow">←</span>
    </a>

  </div>

</section>


      <section id="customs-permits" class="card-box">
  <div class="panel-heading">
    <div>
      <h3>إدارة تصاريح البضائع</h3>
      <p class="page-subtitle">
        تسجيل التصاريح ومراجعة موافقات الجهات المختصة.
      </p>
    </div>
  </div>

  <form id="permit-form" class="manifest-form">

    <label>
      رقم الشحنة
      <select name="shipmentId" required>
        <option value="">اختر الشحنة</option>
        ${detailedShipments.filter((item:any) => { const sid=String(item.shipment_number||item.id); const manifest=Manifests.find(m=>m.id===String(item.manifest_id||'')); const inspected=Inspections.some(i=>i.shipmentId===sid && i.result==='سليم'); const activePermit=Permits.some(p=>p.shipmentId===sid && p.status!=='مرفوض'); return ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(manifest?.status||'') && inspected && !activePermit; }).map((item:any) => `<option value="${escapeHtml(String(item.shipment_number || item.id))}">${escapeHtml(String(item.shipment_number || item.id))} — ${escapeHtml(String(item.goods_type || item.goods_description || ''))}</option>`).join('')}
      </select>
    </label>

    <label>
      نوع البضاعة
      <input name="goodsDescription" id="permit-goods-description" placeholder="يُجلب تلقائياً من سجل الشحنة" readonly required>
    </label>

    <label>
      نوع التصريح
      <input name="permitType" placeholder="تصريح استيراد صحي" required>
    </label>

    <label>
      الجهة المختصة
      <input name="authority" placeholder="اسم الجهة المختصة" required>
    </label>

   <div class="form-note full-width">
  رقم التصريح سيُنشأ تلقائياً عند حفظ البيانات.
</div>

    <label>حالة التصريح<select name="permitStatus" required><option value="Pending">قيد المراجعة</option><option value="Approved">تمت الموافقة</option><option value="Rejected">مرفوض</option></select></label>
    <label>سبب الرفض (إلزامي عند اختيار مرفوض)<input name="rejectionReason" placeholder="سبب الرفض"></label>
    <label>تاريخ انتهاء التصريح (لا يسبق تاريخ رفعه)<input name="expiryDate" type="date" min="${(()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`})()}" required></label>
    <label class="full-width">صورة/ملف تصريح الجهة المختصة (PDF أو صورة)<input name="permitFile" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp" required></label>

    <button type="submit" class="add-btn">
      حفظ التصريح
    </button>
  </form>

  <div class="panel-heading" style="margin-top:25px;">
    <h3>سجل التصاريح</h3>
    <span>الإجمالي: ${Permits.length + eligibleWithoutPermit.length}</span>
  </div>
  <div class="record-status-tabs">
    <button class="${permitStatusFilter==='all'?'active':''}" data-action="permit-filter" data-filter="all">الكل (${Permits.length + eligibleWithoutPermit.length})</button>
    <button class="${permitStatusFilter==='تمت الموافقة'?'active':''}" data-action="permit-filter" data-filter="تمت الموافقة">تمت الموافقة (${Permits.filter(x=>x.status==='تمت الموافقة').length})</button>
    <button class="${permitStatusFilter==='قيد المراجعة'?'active':''}" data-action="permit-filter" data-filter="قيد المراجعة">قيد المراجعة (${pendingPermitCount})</button>
    <button class="${permitStatusFilter==='مرفوض'?'active':''}" data-action="permit-filter" data-filter="مرفوض">مرفوض (${Permits.filter(x=>x.status==='مرفوض').length})</button>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>رقم التصريح</th>
          <th>الشحنة / المانيفست</th>
          <th>البضاعة</th>
          <th>نوع التصريح</th>
          <th>الجهة المختصة</th>
          <th>رقم الموافقة</th>
          <th>تاريخ الرفع</th>
          <th>تاريخ الانتهاء</th>
          <th>المستند</th>
          <th>الحالة</th>
          <th>سبب الرفض</th>
        </tr>
      </thead>
      <tbody>
        ${permitRows || `
          <tr>
            <td colspan="11">لا توجد تصاريح أو شحنات بانتظار التصريح</td>
          </tr>
        `}
      </tbody>
    </table>
  </div>
</section>

<section id="customs-assessment" class="card-box">
  <div class="panel-heading">
    <div>
      <h3>التصنيف والتقييم الجمركي</h3>
      <p class="page-subtitle">
        تسجيل البضائع وتصنيفها وحساب الرسوم الجمركية.
      </p>
    </div>
  </div>

  <form id="assessment-form" class="manifest-form">

    <label>
      الشحنة التي اكتملت معاينتها بنجاح
      <select name="shipmentId" id="customs-shipment-select" required>
        <option value="">اختر شحنة تمت معاينتها بنجاح</option>
        ${detailedShipments.filter((shipment:any) => { const sid=String(shipment.shipment_number||shipment.id); const permits=Permits.filter(p=>p.shipmentId===sid && p.status!=='مرفوض'); return Manifests.some(m=>m.id===String(shipment.manifest_id) && ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(m.status)) && Inspections.some(i => i.shipmentId===sid && i.result === 'سليم' && Boolean(i.certificateNumber)) && permits.every(p=>p.status==='تمت الموافقة') && !CustomsAssessments.some(a=>a.shipmentId===sid); }).map((shipment:any) => {
          const mid = String(shipment.manifest_id || '');
          const manifest = Manifests.find(m => m.id === mid);
          return `<option value="${escapeHtml(String(shipment.shipment_number || shipment.id))}" data-manifest="${escapeHtml(mid)}">${escapeHtml(String(shipment.shipment_number || shipment.id))} — ${escapeHtml(manifest?.vessel || mid)}</option>`;
        }).join('')}
      </select>
      <input type="hidden" name="manifestId" id="customs-manifest-id">
    </label>

    <label>
      وصف البضاعة
      <input name="goodsDescription" placeholder="يُجلب من سجل الشحنة" required readonly>
      <small data-shipment-classification class="page-subtitle">بيانات التصنيف تُجلب من سجل الشحنة.</small>
    </label>

    <label>
      فئة البضاعة في جدول التعريفة المنشور (تجريبي – 2022)
      <select name="tariffGroup" id="assessment-tariff-group" required>
        <option value="">اختر فئة البضاعة</option>
        <option value="general_cargo" data-rate="5">بضائع عامة – 5% (اختيار يدوي عند عدم وجود تصنيف)</option>
        <option value="animal_dairy_fruit_vegetables_coffee_tea" data-rate="40">منتجات حيوانية وألبان وفواكه وخضروات وقهوة وشاي – 40%</option>
        <option value="oilseeds_fats_oils_sugar_confectionery" data-rate="40">بذور زيتية ودهون وزيوت وسكر وحلويات – 40%</option>
        <option value="beverages_tobacco" data-rate="100">مشروبات وتبغ – 100%</option>
        <option value="other_agriculture" data-rate="80">منتجات زراعية أخرى – 80%</option>
        <option value="fish_products" data-rate="45">أسماك ومنتجاتها – 45%</option>
        <option value="minerals_metals_petroleum_chemicals" data-rate="100">معادن وبترول ومواد كيميائية – 100%</option>
        <option value="wood_paper_textiles_clothing_leather_footwear" data-rate="50">أخشاب وورق ومنسوجات وملابس وجلود وأحذية – 50%</option>
        <option value="machinery_transport_manufactures" data-rate="100">آلات ومعدات ومعدات نقل ومصنوعات – 100%</option>
      </select>
      <small class="page-subtitle">اختر «بضائع عامة» بنفسك إذا لم تجد البضاعة ضمن الفئات المنشورة؛ عندها تُعرض نسبة 5%.</small>
    </label>

    <label>
      رمز HS Code (اختياري عند اختيار بضائع عامة)
      <input name="hsCode" placeholder="يُجلب من سجل الشحنة؛ يتطلب اعتماداً إذا لم يكن مؤكداً" readonly>
    </label>

    <label>
      الكمية
      <input name="quantity" type="number" min="0.01"
        step="0.01" required readonly>
    </label>

    <label>
      قيمة البضاعة
      <input name="goodsValue" type="number" min="0.01"
        step="0.01" required readonly>
    </label>

    <label>
      العملة
      <input id="assessment-currency" value="تُحدد تلقائياً من قيمة البضاعة" readonly><input type="hidden" name="currency" id="assessment-currency-code" value="SDG">
    </label>

    <label>طريقة اعتماد القيمة
      <select name="valuationMode" id="valuation-mode" required><option value="declared">اعتماد القيمة المعلنة كما هي</option><option value="adjusted">تعديل القيمة الجمركية المعتمدة</option></select>
    </label>
    <label>القيمة الجمركية المعتمدة
      <input name="customsValue" id="customs-value-input" type="number" min="0.01" step="0.01" required>
    </label>
    <label class="full-width" id="valuation-reason-wrap" style="display:none">سبب تعديل القيمة
      <textarea name="valuationReason" id="valuation-reason" rows="2" placeholder="اذكر سبب التعديل" ></textarea>
    </label>

    <label>
      نسبة الرسوم الجمركية %
      <input name="dutyRate" id="assessment-duty-rate" type="number" min="0"
        max="100" step="0.01" required readonly>
    </label>

    <button type="submit" class="add-btn">
      حفظ التقييم الجمركي
    </button>

  </form>
</section>

<section class="card-box">
  <div class="panel-heading">
    <h3>سجل التقييمات الجمركية</h3>
    <span>الإجمالي: ${CustomsAssessments.length}</span>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>رقم التقييم</th>
          <th>الشحنة / المانيفست</th>
          <th>البضاعة</th>
          <th>فئة التعريفة</th>
          <th>رمز HS</th>
          <th>الكمية</th>
          <th>القيمة الجمركية</th>
          <th>نسبة الرسوم</th>
          <th>الرسوم المستحقة</th>
          <th>الحالة</th>
        </tr>
      </thead>
      <tbody>
        ${CustomsAssessments.map(item => `
          <tr>
            <td>${escapeHtml(item.id)}</td>
            <td>${escapeHtml(item.manifestId)}</td>
            <td>${escapeHtml(item.goodsDescription)}</td>
            <td>${escapeHtml(item.tariffGroupLabel)}</td>
            <td>${escapeHtml(item.hsCode || '—')}</td>
            <td>${item.quantity}</td>
            <td>${item.customsValue} ${escapeHtml(item.currency)}</td>
            <td>${item.dutyRate}%</td>
            <td>${item.customsDuty} ${escapeHtml(item.currency)}</td>
            <td>
              <span class="status-pill ${statusClass(item.status)}">
                ${escapeHtml(item.status)}
              </span>
            </td>
          </tr>
        `).join('') || `
          <tr>
            <td colspan="9">لا توجد تقييمات جمركية مسجلة</td>
          </tr>
        `}
      </tbody>
    </table>
  </div>
</section>

<section id="general-review" class="card-box">

  <div class="panel-heading">
    <div>
      <h3>المراجعة العامة وإذن الخروج</h3>
      <p class="page-subtitle">
        مراجعة اكتمال إجراءات التخليص قبل إصدار إذن الخروج.
      </p>
    </div>
    <span>إجمالي أذونات الخروج: ${ExitPermits.length}</span>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>رقم الشحنة</th>
          <th>رقم المانيفست</th>
          <th>حالة المانيفست</th>
          <th>التفتيش</th>
          <th>التقييم الجمركي</th>
          <th>التصاريح</th>
          <th>إذن الخروج</th>
        </tr>
      </thead>

      <tbody>
      
  ${reviewRows || `
    <tr>
      <td colspan="7">لا توجد شحنات للمراجعة حالياً.</td>
    </tr>
  `}
      </tbody>
    </table>
  </div>

</section>

      <!-- Recent Transactions -->

      <div class="dashboard-grid">

        <section class="card-box dashboard-panel">
          <div class="panel-heading">
            <h3>أحدث بيانات المانيفست</h3>
            <a href="/manifest" data-link>عرض الكل</a>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>رقم المانيفست</th>
                  <th>السفينة</th>
                  <th>الحاويات</th>
                  <th>الحالة</th>
                </tr>
              </thead>

              <tbody>
                ${recentManifests || `
                  <tr>
                    <td colspan="4">لا توجد بيانات حالياً</td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </section>

        <section class="card-box dashboard-panel">
          <div class="panel-heading">
            <h3>أحدث معاملات التفتيش</h3>
            <a href="/inspection" data-link>عرض الكل</a>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>رقم المعاملة</th>
                  <th>رقم الشحنة</th>
                  <th>المفتش</th>
                  <th>النتيجة</th>
                </tr>
              </thead>

              <tbody>
                ${recentInspections || `
                  <tr>
                    <td colspan="4">لا توجد معاملات حالياً</td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </section>

      </div>

      <!-- Summary -->

      <section class="card-box summary-box">
        <h3>ملخص حالة العمليات الجمركية</h3>

        <div class="summary-items">
          <span>مانيفست معتمد:
            <strong>${approvedManifests}</strong>
          </span>

          <span>مانيفست قيد المراجعة:
            <strong>${pendingManifests}</strong>
          </span>

          <span>معاينات سليمة:
            <strong>${safeInspections}</strong>
          </span>

          <span>معاينات تحتاج فحص:
            <strong>${pendingInspections}</strong>
          </span>

          <span>شحنات تم تخليصها:
            <strong>${clearedShipments}</strong>
          </span>

        </div>
      </section>

    </section>
  `;
}

async function loadBrokerDirectory(): Promise<void> {
  const select = document.getElementById('shipment-broker-select') as HTMLSelectElement | null;
  const reassignmentSelect = document.getElementById('broker-reassign-select') as HTMLSelectElement | null;
  if (!select && !reassignmentSelect) return;
  try {
    const response = await api.get<BackendUser[]>('/auth/directory');
    directoryUsers = Array.isArray(response.data) ? response.data : [];
    const brokers = directoryUsers.filter(u => u.is_active && u.role === 'CustomsOfficer');
    const options = '<option value="">اختر المخلص الجمركي</option>' + brokers.map(u => `<option value="${u.id}">${escapeHtml(u.username)} — ${escapeHtml(u.email)}</option>`).join('');
    const chosenBroker = select?.value || '';
    if (select) select.innerHTML = brokers.length ? options : '<option value="">لا توجد حسابات مخلصين نشطة؛ أضف حساباً من إدارة المستخدمين</option>';
    if (select && brokers.some(u => String(u.id) === chosenBroker)) select.value = chosenBroker;
    if (reassignmentSelect) reassignmentSelect.innerHTML = brokers.length ? options : '<option value="">لا توجد حسابات مخلصين نشطة</option>';
  } catch { if (select) select.innerHTML = '<option value="">تعذر تحميل قائمة المخلصين</option>'; if (reassignmentSelect) reassignmentSelect.innerHTML = '<option value="">تعذر تحميل قائمة المخلصين</option>'; }
}

function renderManifestApprovalCard(): string {
  if (!['port', 'admin'].includes(String(getUser()?.role || ''))) return '';
  const rows = Manifests.filter(m => m.status === 'قيد المراجعة').map(m => `<tr><td>${escapeHtml(m.id)}</td><td>${escapeHtml(m.vessel)}</td><td>${detailedShipments.filter((x:any) => String(x.manifest_id) === m.id).length}</td><td><button type="button" class="status-btn" data-action="approve-manifest" data-manifest="${escapeHtml(m.id)}">اعتماد المانيفست</button></td></tr>`).join('');
  return `<section class="card-box"><h3>اعتماد المانيفست</h3><p class="form-note">أضيفي كل شحنات المانيفست أولاً، ثم اعتمديه.</p><div class="table-wrap"><table><thead><tr><th>رقم المانيفست</th><th>السفينة</th><th>عدد الشحنات</th><th>الإجراء</th></tr></thead><tbody>${rows || '<tr><td colspan="4">لا توجد مانيفستات في انتظار الاعتماد.</td></tr>'}</tbody></table></div></section>`;
}

function renderShipmentManagementPage(): string {
  setTimeout(() => { void loadBrokerDirectory(); }, 0);
  return `<div class="page-header"><div><h2>إدارة الشحنات</h2><p class="page-subtitle">يمكن أن يحتوي المانيفست الواحد على عدة شحنات مستقلة.</p></div><button class="primary-btn" data-action="open-shipment-register">عرض سجل الشحنات</button></div>
  <section class="card-box"><form id="shipment-form" class="manifest-form">
    <label>المانيفست<select name="manifestId" required><option value="">اختر مانيفستاً غير معتمد</option>${Manifests.filter(m=>m.status==='قيد المراجعة').map(m=>`<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)} — ${escapeHtml(m.vessel)}</option>`).join('')}</select></label>
    <label>المخلص الجمركي المسؤول<select id="shipment-broker-select" name="brokerUserId" required><option value="">جاري تحميل المخلصين...</option></select></label>
    <label>عدد الحاويات التابعة للشحنة<input name="containers" type="number" min="1" step="1"></label>
    <label>الشاحن<input name="shipper" placeholder="اسم الشاحن"></label>
    <label>المستلم<input name="consignee" placeholder="اسم المستلم"></label>
    <label>نوع البضاعة<select name="goodsType" required><option value="">اختر النوع</option><option>أدوية</option><option>أثاث</option><option>أجهزة إلكترونية</option><option>مواد غذائية</option><option>مواد كيميائية</option><option>ملابس ومنسوجات</option><option>معدات وآلات</option><option>مواد بناء</option><option>بضائع عامة</option></select></label>
    <label>وصف البضاعة<input name="goodsDescription" required minlength="2" placeholder="وصف البضاعة"></label>
    <label>رمز HS Code<input value="يُحدد تلقائياً من مرجع التعريفة" readonly disabled></label>
    <label>الكمية<input name="quantity" type="number" min="1" required></label>
    <label>وحدة الكمية<select name="quantityUnit"><option>عدد</option><option>كرتونة</option><option>جوال</option><option>طرد</option><option>حاوية</option><option>لفة</option><option>لتر</option><option>متر مكعب</option></select></label>
    <label>الوزن<input name="weight" type="number" min="0.01" step="0.01"></label>
    <label>وحدة الوزن<select name="weightUnit"><option value="كجم">كيلوجرام</option><option value="طن">طن</option><option value="جرام">جرام</option><option value="رطل">رطل</option></select></label>
    <label>قيمة البضاعة<input name="goodsValue" type="number" min="0" step="0.01"></label>
    <label>عملة قيمة البضاعة<select name="currency"><option value="USD">دولار أمريكي</option><option value="SDG">جنيه سوداني</option></select></label>
    <button type="submit" class="add-btn">إضافة الشحنة للمانيفست</button>
  </form></section>
  ${renderManifestApprovalCard()}`;
}

function renderShipmentRegisterPage(): string {
  const rows = detailedShipments.map((x:any) => `<tr><td>${escapeHtml(String(x.shipment_number||x.id))}</td><td>${escapeHtml(String(x.manifest_id||''))}</td><td>${escapeHtml(String(x.goods_type||'—'))}</td><td>${escapeHtml(String(x.goods_description||''))}</td><td>${Number(x.quantity||0)} ${escapeHtml(String(x.quantity_unit||'عدد'))}</td><td>${x.weight==null?'—':Number(x.weight)} ${escapeHtml(String(x.weight_unit||'كجم'))}</td><td>${escapeHtml(String(x.hs_code||'يُحدد تلقائياً'))}</td><td>${escapeHtml(String(x.assigned_broker_username||'—'))}</td><td>${escapeHtml(String(x.status||'Pending'))}</td></tr>`).join('');
  return `<div class="page-header"><div><h2>سجل الشحنات</h2><p class="page-subtitle">سجل مستقل عن نموذج إضافة الشحنة.</p></div><button class="secondary-btn" data-action="back-to-shipments">العودة لإضافة شحنة</button></div><section class="card-box"><div class="table-wrap"><table><thead><tr><th>رقم الشحنة</th><th>المانيفست</th><th>نوع البضاعة</th><th>الوصف</th><th>الكمية</th><th>الوزن</th><th>HS Code</th><th>المخلص المسؤول</th><th>الحالة</th></tr></thead><tbody>${rows||'<tr><td colspan="9">لا توجد شحنات مسجلة.</td></tr>'}</tbody></table></div></section><div id="broker-reassignment-modal" class="modal-overlay" style="display:none;"><div class="card-box modal-content"><h3>تغيير المخلص الجمركي</h3><form id="broker-assignment-form" class="manifest-form"><input type="hidden" name="shipment_number"><label>المخلص الجديد<select id="broker-reassign-select" name="broker_user_id" required><option value="">جاري تحميل المخلصين...</option></select></label><label class="full-width">سبب التغيير<textarea name="reason" required minlength="3" rows="3"></textarea></label><div class="form-actions"><button class="add-btn" type="submit">حفظ التغيير</button><button class="secondary-btn" type="button" data-action="close-broker-reassign">إلغاء</button></div></form></div></div>`;
}

function renderInspectionsTable(): string {
  return `
    <div class="page-header">
      <div>
        <h2>إدارة التفتيش والمعاينة</h2>
        <p class="page-subtitle">تسجيل المعاينات ومتابعة نتائج التفتيش وإصدار شهادة المسري.</p>
      </div>
      <button class="primary-btn" data-action="open-inspection-register">عرض سجل المعاينات</button>
    </div>

    <div class="stats-grid">
      <article class="stat-card">
        <span class="stat-icon">🔍</span>
        <div>
          <p>إجمالي المعاينات</p>
          <strong>${Inspections.length}</strong>
        </div>
      </article>

      <article class="stat-card">
        <span class="stat-icon">✅</span>
        <div>
          <p>معاينات تمت الموافقة عليها</p>
          <strong>${Inspections.filter(x => x.result === 'سليم').length}</strong>
        </div>
      </article>

      <article class="stat-card"><span class="stat-icon">⏳</span><div><p>غير معاينة</p><strong>${detailedShipments.filter((sh:any)=>Manifests.some(m=>m.id===String(sh.manifest_id||'')&&['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(m.status))&&!Inspections.some(i=>i.shipmentId===String(sh.shipment_number||sh.id) && !(i.inspector === 'Unassigned' && i.result === 'في انتظار المعاينة'))).length}</strong></div></article>
      <article class="stat-card"><span class="stat-icon">🔄</span><div><p>قيد المعاينة</p><strong>${Inspections.filter(x => x.result === 'قيد المعاينة').length}</strong></div></article>
      <article class="stat-card"><span class="stat-icon">⚠️</span><div><p>معاينات مرفوضة</p><strong>${Inspections.filter(x => x.result === 'مرفوض').length}</strong></div></article>
      <article class="stat-card"><span class="stat-icon">📄</span><div><p>شهادات المعاينة الصادرة</p><strong>${Inspections.filter(x => x.certificateNumber).length}</strong></div></article>
    </div>

    <section class="card-box manifest-form-card">
      <div class="panel-heading">
        <h3>تسجيل معاينة جديدة</h3>
      </div>

      <form id="inspection-form" class="manifest-form">

      <div class="form-note full-width">
        رقم معاملة التفتيش سيُنشأ تلقائياً. هوية المفتش وتاريخ ووقت التسجيل تُحفظ من حساب الدخول.
      </div>

        <label>
            رقم الشحنة
           <select name="shipmentId" id="inspection-shipment-select" required>
             <option value="">اختر الشحنة</option>
             ${detailedShipments.filter((shipment:any) => { const sid=String(shipment.shipment_number || shipment.id); const mid=String(shipment.manifest_id||''); const manifestApproved=Manifests.some(m=>m.id===mid && ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(m.status)); const latest=Inspections.find(i=>i.shipmentId===sid); return manifestApproved && (!latest || (latest.inspector === 'Unassigned' && latest.result === 'في انتظار المعاينة')); }).map((shipment:any) => `<option value="${escapeHtml(String(shipment.shipment_number || shipment.id))}" data-manifest="${escapeHtml(String(shipment.manifest_id))}">${escapeHtml(String(shipment.shipment_number || shipment.id))} — ${escapeHtml(String(shipment.goods_description))}</option>`).join('')}
           </select>
        </label>

        <label>
          رقم المانيفست (يُجلب من الشحنة)
          <input name="manifestId" id="inspection-manifest-field" readonly required>
        </label>
        <div class="form-note full-width" id="inspection-shipment-summary">تُعرض بيانات البضاعة تلقائياً بعد اختيار الشحنة، ولا يعيد المفتش إدخالها.</div>

        <label>
          المفتش المسؤول (تلقائي من الحساب)
          <input name="inspector" value="${escapeHtml(getUser()?.name || getUser()?.username || '')}" readonly required>
        </label>

        <label>
          تاريخ المعاينة
          <input name="inspectionDate" type="text" value="يُسجل تلقائياً عند الحفظ" readonly>
        </label>

        <label>
          نوع المعاينة
          <select name="inspectionType" required>
            <option value="">اختر نوع المعاينة</option>
            <option value="معاينة مستندية">معاينة مستندية</option>
            <option value="معاينة ميدانية">معاينة ميدانية</option>
            <option value="معاينة مستندية وميدانية">معاينة مستندية وميدانية</option>
          </select>
        </label>

        <label>
          نتيجة التفتيش
          <select name="result" required>
            <option value="">اختر النتيجة</option>
            <option value="سليم">تمت الموافقة</option>
            <option value="مرفوض">مرفوضة</option>
          </select>
        </label>

        <div class="form-note">رقم شهادة المعاينة يُنشأ تلقائياً عند اعتماد نتيجة سليمة.</div>

        <label>الاختلافات المكتشفة<input name="discrepancies" placeholder="لا توجد / اذكر الاختلاف"></label>
        <label>توصية المفتش<select name="recommendation"><option value="">اختر التوصية</option><option value="مطابقة">مطابقة</option><option value="إحالة لمراجعة إضافية">إحالة لمراجعة إضافية</option><option value="إيقاف الإجراءات">إيقاف الإجراءات</option></select></label>
        <label class="full-width">
          ملاحظات المفتش ونتائج المعاينة
          <textarea name="notes" rows="3"></textarea>
        </label>

        <button type="submit" class="add-btn">
          حفظ بيانات المعاينة
        </button>
      </form>
    </section>


  `;
}

function renderManifestRegisterPage(): string {
  const visible = manifestStatusFilter === 'all' ? Manifests : Manifests.filter(x=>x.status===manifestStatusFilter);
  const rows = visible.map(item => { const related=detailedShipments.filter((x:any)=>String(x.manifest_id)===item.id); const paid=related.filter((x:any)=>x.port_fees_paid).length; const approveAction = item.status === 'قيد المراجعة' ? 'في انتظار الاعتماد' : item.status === 'معتمد' ? 'تم الاعتماد' : '—'; return `<tr><td><button class="text-link-btn" data-action="manifest-details" data-manifest="${escapeHtml(item.id)}">${escapeHtml(item.id)}</button></td><td>${escapeHtml(item.vessel)}</td><td>${escapeHtml(item.voyage)}</td><td>${escapeHtml(item.agent)}</td><td>${related.length ? escapeHtml([...new Set(related.map((x:any)=>x.assigned_broker_username).filter(Boolean))].join('، ') || '—') : '—'}</td><td>${escapeHtml(item.eta)}</td><td>${escapeHtml(item.receptionPort)}</td><td>${related.reduce((sum:number,x:any)=>sum+Number(x.containers||0),0)}</td><td><span class="status-pill ${statusClass(item.status)}">${item.status}</span></td><td>${approveAction}</td><td>${related.length ? `${paid} من ${related.length} شحنة سددت رسوم الميناء` : 'لا توجد شحنات بعد'}</td><td>${related.length ? `${related.filter((x:any)=>Boolean(x.final_release_number)).length} من ${related.length} شحنة صدر لها إفراج جمركي` : 'لا توجد شحنات بعد'}</td></tr>`; }).join('');
  return `<div class="page-header"><div><h2>سجل بيانات المانيفست</h2><p class="page-subtitle">اختاري حالة المانيفست لعرض السجلات المطابقة فقط.</p></div><button class="secondary-btn" data-action="back-to-manifest">العودة لتسجيل مانيفست</button></div>
  <div class="record-status-tabs"><button data-action="manifest-filter" data-filter="all" class="${manifestStatusFilter==='all'?'active':''}">الكل (${Manifests.length})</button><button data-action="manifest-filter" data-filter="قيد المراجعة" class="${manifestStatusFilter==='قيد المراجعة'?'active':''}">قيد المراجعة (${Manifests.filter(x=>x.status==='قيد المراجعة').length})</button><button data-action="manifest-filter" data-filter="معتمد" class="${manifestStatusFilter==='معتمد'?'active':''}">معتمد (${Manifests.filter(x=>x.status==='معتمد').length})</button><button data-action="manifest-filter" data-filter="إفراج جزئي" class="${manifestStatusFilter==='إفراج جزئي'?'active':''}">إفراج جزئي (${Manifests.filter(x=>x.status==='إفراج جزئي').length})</button><button data-action="manifest-filter" data-filter="تم الإفراج النهائي" class="${manifestStatusFilter==='تم الإفراج النهائي'?'active':''}">تم الإفراج النهائي (${Manifests.filter(x=>x.status==='تم الإفراج النهائي').length})</button></div>
  <section class="card-box"><div class="table-wrap"><table><thead><tr><th>رقم المانيفست</th><th>السفينة</th><th>الرحلة</th><th>الوكيل الملاحي</th><th>المخلصون حسب الشحنات</th><th>الوصول المتوقع</th><th>ميناء الاستقبال</th><th>إجمالي الحاويات</th><th>الحالة</th><th>إجراء الاعتماد</th><th>سداد رسوم الشحنات</th><th>الإفراج عن الشحنات</th></tr></thead><tbody>${rows||'<tr><td colspan="12">لا توجد مانيفستات في الحالة المحددة.</td></tr>'}</tbody></table></div></section>`;
}

function renderInspectionRegisterPage(): string {
  const uninspected = detailedShipments.filter((sh:any)=>Manifests.some(m=>m.id===String(sh.manifest_id||'') && ['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(m.status)) && !Inspections.some(i=>i.shipmentId===String(sh.shipment_number||sh.id) && !(i.inspector === 'Unassigned' && i.result === 'في انتظار المعاينة'))).map((sh:any)=>({virtual:true,id:'—',shipmentId:String(sh.shipment_number||sh.id),manifestId:String(sh.manifest_id||''),inspector:'—',inspectionDate:'—',inspectionType:'—',result:'غير معاينة',certificateNumber:''}));
  const allRows:any[]=[...Inspections,...uninspected];
  const visible = inspectionStatusFilter === 'all' ? allRows : allRows.filter(x=>x.result===inspectionStatusFilter);
  const rows = visible.map((item:any) => { const index=Inspections.indexOf(item); return `<tr><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.shipmentId)}</td><td>${escapeHtml(item.manifestId)}</td><td>${escapeHtml(item.inspector)}</td><td>${escapeHtml(item.inspectionDate)}</td><td>${escapeHtml(item.inspectionType)}</td><td><span class="status-pill ${statusClass(item.result)}">${item.result==='سليم'?'تمت الموافقة':item.result==='مرفوض'?'مرفوضة':item.result}</span></td><td>${escapeHtml(item.certificateNumber||'—')}</td><td>${item.virtual ? 'لم تبدأ المعاينة' : `<button class="status-btn" data-action="toggle-inspection" data-index="${index}">تحديث النتيجة</button>`}</td></tr>`; }).join('');
  return `<div class="page-header"><div><h2>سجل المعاينات</h2><p class="page-subtitle">ثلاث حالات للشحنة: غير معاينة، مرفوضة، تمت الموافقة.</p></div><button class="secondary-btn" data-action="back-to-inspection">العودة لتسجيل معاينة</button></div>
  <div class="record-status-tabs"><button data-action="inspection-filter" data-filter="all" class="${inspectionStatusFilter==='all'?'active':''}">الكل (${allRows.length})</button><button data-action="inspection-filter" data-filter="غير معاينة" class="${inspectionStatusFilter==='غير معاينة'?'active':''}">غير معاينة (${uninspected.length})</button><button data-action="inspection-filter" data-filter="مرفوض" class="${inspectionStatusFilter==='مرفوض'?'active':''}">مرفوضة (${Inspections.filter(x=>x.result==='مرفوض').length})</button><button data-action="inspection-filter" data-filter="سليم" class="${inspectionStatusFilter==='سليم'?'active':''}">تمت الموافقة (${Inspections.filter(x=>x.result==='سليم').length})</button></div>
  <section class="card-box"><div class="table-wrap"><table><thead><tr><th>رقم المعاملة</th><th>رقم الشحنة</th><th>المانيفست</th><th>المفتش</th><th>التاريخ</th><th>نوع المعاينة</th><th>النتيجة</th><th>الشهادة</th><th>الإجراء</th></tr></thead><tbody>${rows||'<tr><td colspan="9">لا توجد معاينات في الحالة المحددة.</td></tr>'}</tbody></table></div></section>`;
}

function renderVoyagesTodayPage(): string {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toDateString();
  const arrivals = Manifests.filter(m => {
    const eta = new Date(m.eta);
    return !Number.isNaN(eta.getTime()) && eta.toDateString() === today;
  }).sort((a,b) => new Date(a.eta).getTime() - new Date(b.eta).getTime());
  const rows = arrivals.map(m => {
    const eta = new Date(m.eta);
    const remaining = eta.getTime() - now.getTime();
    const remainingText = remaining <= 0 ? 'موعد الوصول حان / متأخر' : `${Math.floor(remaining/3600000)} ساعة و${Math.floor((remaining%3600000)/60000)} دقيقة`;
    return `<tr><td>${escapeHtml(m.eta.replace('T',' '))}</td><td>${escapeHtml(m.vessel)}</td><td>${escapeHtml(m.voyage)}</td><td>${escapeHtml(remainingText)}</td><td>${escapeHtml(m.receptionPort)}</td></tr>`;
  }).join('');
  return `<div class="page-header"><div><h2>جدول الرحلات البحرية – رحلات اليوم</h2><p class="page-subtitle">يتولد الجدول تلقائياً من تاريخ ووقت الوصول المتوقع وميناء الاستقبال المسجلين في المانيفست.</p></div><button class="secondary-btn" data-action="refresh-voyages">تحديث الجدول</button></div>
  <section class="card-box"><div class="table-wrap"><table><thead><tr><th>تاريخ ووقت الوصول المتوقع</th><th>اسم السفينة</th><th>رقم الرحلة</th><th>الوقت المتبقي</th><th>ميناء الاستقبال</th></tr></thead><tbody>${rows || '<tr><td colspan="5">لا توجد رحلات مجدولة للوصول اليوم.</td></tr>'}</tbody></table></div></section>`;
}

function renderPortDashboard(): string {
  setTimeout(() => { void loadFinancePageData(); }, 0);
  return `
    <div class="page-header">
      <h2>إدارة الميناء</h2>
      <p>إدارة رسوم الخدمات والفواتير وتسوية الرسوم والإفراج النهائي.</p>
    </div>

    <div class="card-box">
      <h3>رسوم الميناء وفواتير الخدمات لكل شحنة</h3>
      <div class="table-container"><table><thead><tr><th>رقم الشحنة</th><th>المانيفست</th><th>السفينة</th><th>رسوم الميناء</th><th>حالة السداد</th><th>فاتورة الميناء</th><th>الإجراءات</th></tr></thead><tbody>
      ${detailedShipments.filter((shipment:any)=>Boolean(shipment.final_release_number)).map((shipment:any) => { const m=Manifests.find(x=>x.id===String(shipment.manifest_id)); const sid=String(shipment.shipment_number || shipment.id); const invoice=(((window as any).__portInvoiceMap)||new Map()).get(sid); return `<tr><td>${escapeHtml(sid)}</td><td>${escapeHtml(String(shipment.manifest_id || ''))}</td><td>${escapeHtml(m?.vessel || '—')}</td><td>${shipment.port_fees_amount == null ? 'لم تُحتسب بعد' : `${Number(shipment.port_fees_amount).toFixed(2)} ${escapeHtml(shipment.port_fees_currency || '')}`}</td><td>${shipment.port_fees_paid ? 'تم السداد' : 'لم يتم السداد'}</td><td>${invoice ? `${escapeHtml(String(invoice.invoice_number||''))} — ${escapeHtml(String(invoice.status||''))}` : shipment.port_fees_amount!=null ? 'رسوم مسجلة – لم تصدر فاتورة' : '—'}</td><td>${!invoice ? `<button class="status-btn" data-action="pay-port-fees" data-shipment="${escapeHtml(sid)}">إضافة رسوم خدمة</button>` : ''} ${!invoice && shipment.port_fees_amount!=null && !shipment.port_fees_paid ? `<button class="primary-btn" data-action="issue-port-invoice" data-shipment="${escapeHtml(sid)}">إصدار فاتورة الميناء</button>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="7">لا توجد شحنات صدر لها إفراج جمركي نهائي بعد.</td></tr>'}
      </tbody></table></div>
    </div>
    <div class="card-box"><h3>فواتير الميناء الصادرة</h3><div class="table-wrap"><table><thead><tr><th>رقم الفاتورة</th><th>الشحنة</th><th>المبلغ</th><th>الحالة</th></tr></thead><tbody id="port-invoices-body"><tr><td colspan="4">جاري تحميل الفواتير...</td></tr></tbody></table></div></div>

    <div class="card-box"><h3>أذونات الخروج وخروج الشحنات</h3><p class="page-subtitle">إدارة الميناء تصدر إذن الخروج لكل شحنة بعد استيفاء شروطها، ثم يسجل الإفراج النهائي بصورة مستقلة.</p>
      <div class="table-wrap"><table><thead><tr><th>رقم الشحنة</th><th>المانيفست</th><th>وصف البضاعة</th><th>حالة رسوم الميناء</th><th>إذن الخروج</th><th>حالة خروج الشحنة</th></tr></thead><tbody>
      ${detailedShipments.filter((shipment:any)=>Boolean(shipment.final_release_number)).map((shipment:any) => { const sid=String(shipment.shipment_number || shipment.id); const mid=String(shipment.manifest_id || ''); const permit=ExitPermits.find(x=>x.shipmentId===sid); const paid=Boolean(shipment.port_fees_paid); return `<tr><td>${escapeHtml(sid)}</td><td>${escapeHtml(mid)}</td><td>${escapeHtml(String(shipment.goods_description || ''))}</td><td>${paid ? 'مسددة' : 'غير مسددة'}</td><td>${permit ? escapeHtml(permit.id) : paid ? `<button class="status-btn" data-action="issue-exit-permit" data-shipment="${escapeHtml(sid)}" data-manifest="${escapeHtml(mid)}">إصدار إذن الخروج</button>` : 'بانتظار سداد فاتورة الميناء'}</td><td>${shipment.gate_out_at ? `خرجت ${escapeHtml(String(shipment.gate_out_at))}` : permit && paid ? `<button class="primary-btn" data-action="complete-gate-out" data-shipment="${escapeHtml(sid)}" data-permit="${escapeHtml(permit.id)}">تأكيد خروج الشحنة</button>` : 'بانتظار سداد رسوم الميناء وإذن الخروج'}</td></tr>`; }).join('') || '<tr><td colspan="6">لا توجد شحنات مفرج عنها جمركياً.</td></tr>'}
      </tbody></table></div>
    </div>

    <div class="card-box"><h3>طلب أمانة ضمان مؤقتة</h3><p class="page-subtitle">تُطلب الأمانة عند الحاجة فقط، وتُحدد قيمتها وسببها من إدارة الميناء. لا تُضاف إلى رسوم الشحنة.</p>
      <form id="deposit-request-form" class="manifest-form"><label>رقم الشحنة<select name="shipment_number" id="deposit-shipment-select" required><option value="">اختر الشحنة</option>${detailedShipments.map((sh:any)=>`<option value="${escapeHtml(String(sh.shipment_number||sh.id))}" data-manifest="${escapeHtml(String(sh.manifest_id||''))}">${escapeHtml(String(sh.shipment_number||sh.id))} — ${escapeHtml(String(sh.goods_type||sh.goods_description||''))}</option>`).join('')}</select></label><label>رقم المانيفست<input name="manifest_id" id="deposit-manifest-field" readonly></label><label>مبلغ الأمانة<input name="amount" type="number" min="0.01" step="0.01" required></label><label>العملة<select name="currency"><option value="SDG">SDG</option><option value="USD">USD</option></select></label><label class="full-width">سبب طلب الأمانة<textarea name="reason" required minlength="3"></textarea></label><button type="submit" class="primary-btn">إرسال طلب الأمانة للحسابات</button></form>
    </div>

    <div id="fees-modal" class="modal-overlay" style="display:none;">
      <div class="card-box modal-content">
        <h3>تسجيل رسوم خدمة مينائية</h3>
        <p id="fees-manifest-number"></p>

        <form id="fees-form">
          <p class="page-subtitle">اختاري الخدمات والكميات؛ الأسعار تُحمّل تلقائياً من جدول التعرفة التقديري بالجنيه السوداني. لا يوجد تحويل عملات. أول 10 أيام تخزين مجانية.</p>
          <div class="table-wrap"><table><thead><tr><th>اختيار</th><th>نوع الخدمة</th><th>الكمية</th><th>الأيام</th><th>سعر الوحدة (جنيه)</th><th>معامل الحاوية</th></tr></thead><tbody>
          ${[
            ['مناولة الحاويات','250,000 جنيه للحاوية 20 قدم'],['الخدمات البحرية - قدوم ومغادرة','1,000,000 جنيه/عملية'],['استخدام الرصيف','50,000 جنيه/يوم'],['البضائع العامة','18,000 جنيه/طن'],['المركبات','140,000 جنيه/مركبة'],['المواشي','5,000 جنيه/رأس'],['الأرضيات والتخزين','35,000 جنيه/حاوية 20 قدم/يوم'],['إعادة مناولة الحاوية','100,000 جنيه/عملية'],['نقل الحاوية داخل الميناء','75,000 جنيه/حاوية'],['تحميل البضائع العامة','15,000 جنيه/طن'],['تفريغ البضائع العامة','18,000 جنيه/طن'],['تخزين البضائع العامة','2,500 جنيه/طن/يوم'],['خدمات ساحة إضافية','10,000 جنيه/حاوية/يوم']
          ].map(([name,guide],i)=>`<tr><td><input type="checkbox" name="selected_services" value="${name}" aria-label="اختيار ${name}"></td><td><strong>${name}</strong><small style="display:block">${guide}</small></td><td><input type="number" name="quantity_${i}" min="0.01" step="0.01" value="1" style="width:90px"></td><td><input type="number" name="days_${i}" min="1" step="1" value="1" style="width:75px"></td><td><input type="number" name="rate_${i}" min="0.01" step="0.01" value="${[250000,1000000,50000,18000,140000,5000,35000,100000,75000,15000,18000,2500,10000][i]}" readonly style="width:125px"></td><td>${i===0?'<select name="teu_factor" style="width:100px"><option value="1">20 قدم</option><option value="1.6">40 قدم</option></select>':'—'}</td></tr>`).join('')}
          </tbody></table></div>
          <p class="page-subtitle">الأسعار تقديرية أولية وليست تعرفة رسمية معتمدة. تحفظ كل فاتورة نسخة رقم التعرفة المستخدمة.</p>
          <input type="hidden" name="currency" value="SDG">
          <div style="display:flex;gap:10px;margin-top:15px;"><button type="submit" class="add-btn">حفظ الخدمات المختارة</button><button type="button" class="status-btn" data-action="close-fees">إلغاء</button></div>
        </form>
      </div>
    </div>
  `;
}

function renderManifestsTable(): string {
  setTimeout(() => { void loadBrokerDirectory(); }, 0);
  return `

    <div class="page-header">
      <div>
        <h2>إدارة الميناء</h2>
        <p class="page-subtitle">تسجيل ومراجعة المانيفست وتسوية الرسوم وإصدار الإفراج النهائي.</p>
      </div>
      <button class="primary-btn" data-action="open-manifest-register">عرض سجل المانيفست</button>
    </div>

    <section class="card-box manifest-form-card">
      <div class="panel-heading">
        <h3>إضافة بيان مانيفست جديد</h3>
      </div>

      <form id="manifest-form" class="manifest-form">

        <div class="form-note">
  رقم المانيفست سيُنشأ تلقائياً عند حفظ البيانات.
</div>

        <label>اسم السفينة
          <input name="vessel" placeholder="اسم السفينة" required>
        </label>

        <label>رقم الرحلة
          <input name="voyage" placeholder="NV-2026-02" required>
        </label>

        <label>الوكيل الملاحي
          <input name="agent" placeholder="اسم الوكالة الملاحية" required>
        </label>

        <label>تاريخ ووقت الوصول المتوقع
          <input name="eta" type="datetime-local" required>
        </label>

        <label>ميناء الاستقبال
          <input name="receptionPort" placeholder="مثال: ميناء بورتسودان" required>
        </label>

        <label>تاريخ تقديم المانيفست
          <input name="submittedAt" type="date" required>
        </label>

        <button type="submit" class="add-btn">
          حفظ المانيفست
        </button>
      </form>

      <p class="form-note">
        ستُسجّل البيانات الجديدة بحالة قيد المراجعة.
      </p>
    </section>


<div id="fees-modal" class="modal-overlay" style="display:none;">
  <div class="card-box modal-content">
    <h3>تسجيل رسوم خدمة مينائية</h3>

    <p id="fees-manifest-number"></p>

    <form id="fees-form">
      <label>
        قيمة الرسوم
        <input
          type="number"
          name="amount"
          min="0.01"
          step="0.01"
          placeholder="أدخل قيمة الرسوم"
          required
        >
      </label>
      <label>عملة رسوم الميناء<input name="currency" value="SDG" readonly required></label>

      <div style="display:flex;gap:10px;margin-top:15px;">
        <button type="submit" class="add-btn">
          تأكيد السداد
        </button>

        <button type="button" class="status-btn"
          data-action="close-fees">
          إلغاء
        </button>
      </div>
    </form>
  </div>
</div>

  `;
}

function applyPermissions(user: SessionUser): void {
  const allowed = PERMISSIONS[user.role];

  const roleNames: Record<Role, string> = {
    admin: 'مدير النظام',
    'customs-officer': 'المخلّص الجمركي',
    inspector: 'مفتش الجمارك',
    port: 'موظف الميناء',
    accountant: 'المحاسب'
  };

  const badge = document.getElementById('user-badge');

  if (badge) {
    badge.textContent = `${user.name} (${roleNames[user.role]})`;
  }
  // واجهة مدير النظام مخصصة لإدارة المستخدمين ومراجعة سجل النشاط فقط.
  const adminOnlyHide = user.role === 'admin';
  ['notification-shortcut', 'unified-search-form', 'data-sync-status'].forEach(id => {
    const element = document.getElementById(id);
    if (element) element.style.display = adminOnlyHide ? 'none' : '';
  });

  document.querySelectorAll<HTMLAnchorElement>('.sidebar a[data-link]').forEach((anchor) => {
    const href = anchor.getAttribute('href') || '';
    const item = anchor.parentElement?.tagName === 'LI' ? anchor.parentElement : anchor;
    item.style.display = allowed.includes(href) ? '' : 'none';
  });
  document.querySelectorAll<HTMLElement>('.sidebar .customs-menu').forEach(parent => {
    const hasVisibleChild = Array.from(parent.querySelectorAll<HTMLAnchorElement>('a[data-link]')).some(a => allowed.includes(a.getAttribute('href') || ''));
    parent.style.display = hasVisibleChild ? '' : 'none';
  });
  document.querySelectorAll<HTMLElement>('.sidebar .port-menu').forEach(parent => {
    const hasVisibleChild = Array.from(parent.querySelectorAll<HTMLAnchorElement>('a[data-link]')).some(a => allowed.includes(a.getAttribute('href') || ''));
    parent.style.display = hasVisibleChild ? '' : 'none';
  });
}

function getUser(): SessionUser | null {
  const savedUser = localStorage.getItem('auth_user');

  if (!savedUser) return null;

  try {
    const user = JSON.parse(savedUser) as SessionUser;

    if (!user.username || !user.name ||
        !['admin', 'customs-officer', 'inspector', 'port', 'accountant'].includes(user.role)) {
      return null;
    }

    return user;
  } catch {
    return null;
  }
}

const roleNames: Record<Role, string> = {
  admin: 'مدير النظام',
  'customs-officer': 'المخلّص الجمركي',
  inspector: 'مفتش الجمارك',
  port: 'موظف الميناء',
  accountant: 'المحاسب'
};

const userRows = '<tr><td colspan="6">جاري تحميل المستخدمين من الخادم...</td></tr>';

async function loadFinancePageData(): Promise<void> {
  const [invoices, deposits, charges, payments] = await Promise.all([
    api.get('/finance/invoices').catch(() => ({data:[]})),
    api.get('/finance/deposits').catch(() => ({data:[]})),
    api.get('/finance/charges').catch(() => ({data:[]})),
    api.get('/finance/payments').catch(() => ({data:[]}))
  ]);
  const fill = (id: string, rows: any[], columns: string[]) => {
    const body = document.getElementById(id);
    if (!body) return;
    body.innerHTML = rows.map(row => `<tr>${columns.map(key => `<td>${escapeHtml(String(row[key] ?? '—'))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${columns.length}">لا توجد سجلات حالياً.</td></tr>`;
  };
  const invoiceRows = invoices.data || [];
  (window as any).__portInvoiceMap = new Map(invoiceRows.map((x:any)=>[String(x.shipment_number),x]));
  const portInvoiceBody = document.getElementById('port-invoices-body');
  if (portInvoiceBody) portInvoiceBody.innerHTML = invoiceRows.map((row:any)=>`<tr><td>${escapeHtml(String(row.invoice_number||''))}</td><td>${escapeHtml(String(row.shipment_number||''))}</td><td>${Number(row.total_amount||0).toFixed(2)} ${escapeHtml(String(row.currency||''))}</td><td>${escapeHtml(String(row.status||''))}</td></tr>`).join('') || '<tr><td colspan="4">لم تصدر فواتير ميناء بعد.</td></tr>';
  document.querySelectorAll<HTMLButtonElement>('[data-action=issue-port-invoice], [data-action=pay-port-fees]').forEach(btn=>{if((window as any).__portInvoiceMap.has(String(btn.dataset.shipment||''))) btn.remove();});
  const invoiceBody = document.getElementById('finance-invoices-body');
  if (invoiceBody) invoiceBody.innerHTML = invoiceRows.map((row:any) => `<tr><td>${escapeHtml(String(row.invoice_number||''))}</td><td>${escapeHtml(String(row.shipment_number||''))}</td><td>${escapeHtml(String(row.source_department||'إدارة الميناء'))}</td><td>${Number(row.total_amount||0).toFixed(2)}</td><td>${escapeHtml(String(row.currency||''))}</td><td>${Number(row.paid_amount||0).toFixed(2)}</td><td>${Number(row.balance||0).toFixed(2)}</td><td>${escapeHtml(String(row.status||''))}</td><td><button class="secondary-btn" data-action="print-finance-invoice" data-invoice="${escapeHtml(String(row.invoice_number||''))}">طباعة</button></td></tr>`).join('') || '<tr><td colspan="9">لا توجد فواتير حالياً.</td></tr>';
  const invoiceSelect = document.getElementById('finance-invoice-select') as HTMLSelectElement|null; if(invoiceSelect) invoiceSelect.innerHTML='<option value="">اختر الفاتورة</option>'+invoiceRows.filter((row:any)=>Number(row.balance)>0).map((row:any)=>`<option value="${escapeHtml(String(row.invoice_number||''))}" data-shipment="${escapeHtml(String(row.shipment_number||''))}">${escapeHtml(String(row.invoice_number||''))} — ${escapeHtml(String(row.shipment_number||''))} — متبقي ${Number(row.balance).toFixed(2)}</option>`).join('');
  const depositBody = document.getElementById('finance-deposits-body');
  if (depositBody) depositBody.innerHTML = (deposits.data || []).map((row:any) => `<tr><td>${escapeHtml(String(row.shipment_number || ''))}</td><td>${escapeHtml(String(row.reason || ''))}</td><td>${escapeHtml(String(row.amount ?? ''))}</td><td>${escapeHtml(String(row.received_amount ?? 0))}</td><td>${escapeHtml(String(row.balance ?? ''))}</td><td>${escapeHtml(String(row.receipt_number || 'لم يصدر بعد'))}</td><td>${escapeHtml(String(row.status || ''))}</td><td><button class="status-btn" data-action="receive-deposit" data-deposit-id="${escapeHtml(String(row.id))}">تسجيل استلام</button> <button class="secondary-btn" data-action="settle-deposit" data-deposit-id="${escapeHtml(String(row.id))}">تسوية/رد</button></td></tr>`).join('') || '<tr><td colspan="8">لا توجد أمانات مسجلة.</td></tr>';
  fill('finance-charges-body', charges.data || [], ['shipment_number','description','amount','currency','created_by','status']);
  const paymentBody = document.getElementById('finance-payments-body');
  if (paymentBody) paymentBody.innerHTML = (payments.data || []).map((row:any) => `<tr><td>${escapeHtml(String(row.receipt_number || '—'))}</td><td>${escapeHtml(String(row.invoice_number || row.invoice_id || ''))}</td><td>${row.method === 'Electronic' ? 'إلكتروني' : 'كاش'}</td><td>${escapeHtml(String(row.amount ?? ''))}</td><td>${escapeHtml(String(row.reference_number || '—'))}</td><td>${escapeHtml(String(row.status || ''))}</td><td>${escapeHtml(String(row.recorded_by || ''))}</td><td>${row.status === 'PendingVerification' ? `<button class="status-btn" data-action="verify-finance-payment" data-payment-id="${escapeHtml(String(row.id))}">تأكيد وصول المبلغ</button>` : `<button class="secondary-btn" data-action="print-finance-receipt" data-payment-id="${escapeHtml(String(row.id))}">طباعة الإيصال</button>`}</td></tr>`).join('') || '<tr><td colspan="8">لا توجد مدفوعات مسجلة.</td></tr>';
}

function renderAccountsPage(): string {
  setTimeout(() => { void loadFinancePageData(); }, 0);
  return `<div class="page-header"><div><h2>إدارة الحسابات المركزية</h2><p class="page-subtitle">استقبال فواتير الميناء الصادرة من إدارة الميناء وتحصيلها وإصدار الإيصالات. الرسوم الجمركية تُحصّل داخل الحسابات الجمركية.</p></div></div>
  <section class="card-box"><h3>تسجيل تحصيل فاتورة ميناء</h3><form id="finance-payment-form" class="manifest-form"><label>رقم الفاتورة<select name="invoice_number" id="finance-invoice-select" required><option value="">اختر الفاتورة</option></select><small id="finance-invoice-shipment-hint" class="form-note"></small></label><label>طريقة الدفع<select name="method"><option value="Cash">كاش</option><option value="Electronic">إلكتروني</option></select></label><label>المبلغ<input name="amount" type="number" min="0.01" step="0.01" required></label><label>رقم العملية البنكية<input name="reference_number" id="finance-bank-reference" disabled></label><label class="full-width" id="finance-payment-attachment-wrap" style="opacity:.5">صورة إشعار الدفع الإلكتروني<input name="payment_attachment" type="file" accept=".jpg,.jpeg,.png,.webp,.pdf" id="finance-payment-attachment" disabled></label><label class="full-width">ملاحظات<textarea name="notes"></textarea></label><button class="primary-btn" type="submit">تسجيل الدفع</button></form><p class="form-note">الدفع الإلكتروني يُسجل قيد التحقق ولا يُحتسب مدفوعاً حتى تتم مراجعته واعتماده.</p></section>
  <section class="card-box"><h3>فواتير الميناء الواردة</h3><div class="table-wrap"><table><thead><tr><th>رقم الفاتورة</th><th>الشحنة</th><th>الجهة</th><th>المبلغ</th><th>العملة</th><th>المدفوع</th><th>المتبقي</th><th>الحالة</th><th>الإجراء</th></tr></thead><tbody id="finance-invoices-body"><tr><td colspan="9">جاري التحميل...</td></tr></tbody></table></div></section>
  <section class="card-box"><h3>الأمانات المالية</h3><div class="table-wrap"><table><thead><tr><th>الشحنة</th><th>السبب</th><th>المبلغ</th><th>المستلم</th><th>الرصيد</th><th>رقم إيصال الأمانة</th><th>الحالة</th><th>الإجراء</th></tr></thead><tbody id="finance-deposits-body"><tr><td colspan="8">جاري التحميل...</td></tr></tbody></table></div></section>
  <section class="card-box"><h3>سجل المدفوعات</h3><div class="table-wrap"><table><thead><tr><th>رقم الإيصال</th><th>الفاتورة</th><th>الطريقة</th><th>المبلغ</th><th>مرجع العملية</th><th>الحالة</th><th>المحاسب</th><th>الإجراء</th></tr></thead><tbody id="finance-payments-body"><tr><td colspan="8">جاري التحميل...</td></tr></tbody></table></div></section>`;
}

async function loadCustomsAccountsData(): Promise<void> {
  const [invoices, payments] = await Promise.all([api.get('/customs-finance/invoices').catch(()=>({data:[]})),api.get('/customs-finance/payments').catch(()=>({data:[]}))]);
  const rows = invoices.data || [];
  (window as any).__customsPaidShipments = new Set(rows.filter((x:any)=>x.status==='Paid' && Number(x.balance)===0).map((x:any)=>String(x.shipment_number)));
  const body=document.getElementById('customs-invoices-body');
  if(body) body.innerHTML=rows.map((x:any)=>`<tr><td>${escapeHtml(String(x.invoice_number||''))}</td><td>${escapeHtml(String(x.shipment_number||''))}</td><td>${Number(x.total_amount||0).toFixed(2)} ${escapeHtml(String(x.currency||''))}</td><td>${Number(x.paid_amount||0).toFixed(2)}</td><td>${Number(x.balance||0).toFixed(2)}</td><td>${escapeHtml(String(x.status||''))}</td></tr>`).join('')||'<tr><td colspan="6">لا توجد فواتير جمركية.</td></tr>';
  const activeInvoiceStatuses = new Set(['Issued','PartiallyPaid','Paid','صادرة','مدفوعة جزئياً','مدفوعة']);
  const issuedShipments=new Set(rows.filter((x:any)=>activeInvoiceStatuses.has(String(x.status||''))).map((x:any)=>String(x.shipment_number||'')));
  const issueSelect=document.querySelector<HTMLSelectElement>('#customs-finance-invoice-form select[name=shipment_number]');
  if(issueSelect){ for(const option of Array.from(issueSelect.options)){ if(option.value && issuedShipments.has(option.value)) option.remove(); } }
  const select=document.getElementById('customs-invoice-select') as HTMLSelectElement|null;
  if(select) select.innerHTML='<option value="">اختر فاتورة جمركية غير مسددة</option>'+rows.filter((x:any)=>Number(x.balance)>0).map((x:any)=>`<option value="${escapeHtml(String(x.invoice_number))}">${escapeHtml(String(x.invoice_number))} — ${escapeHtml(String(x.shipment_number))} — متبقي ${Number(x.balance).toFixed(2)} ${escapeHtml(String(x.currency||''))}</option>`).join('');
  const payBody=document.getElementById('customs-payments-body');
  if(payBody) payBody.innerHTML=(payments.data||[]).map((x:any)=>`<tr><td>${escapeHtml(String(x.receipt_number||''))}</td><td>${escapeHtml(String(x.invoice_number||''))}</td><td>${escapeHtml(String(x.shipment_number||''))}</td><td>${Number(x.amount||0).toFixed(2)} ${escapeHtml(String(x.currency||''))}</td><td>${escapeHtml(String(x.recorded_by||''))}</td><td>${escapeHtml(String(x.created_at||''))}</td><td><button class="secondary-btn" data-action="print-customs-receipt" data-payment-id="${escapeHtml(String(x.id||''))}">طباعة الإيصال</button></td></tr>`).join('')||'<tr><td colspan="7">لا توجد إيصالات.</td></tr>';
}

function renderCustomsAccountsPage(): string {
  setTimeout(()=>{ void loadCustomsAccountsData(); },0);
  const candidates=detailedShipments.filter((sh:any)=>{
    const sid=String(sh.shipment_number||sh.id);
    const hasAssessment=CustomsAssessments.some((a:any)=>String(a.shipmentId||'')===sid && ['تم التقييم','Assessed','Approved'].includes(String(a.status||'تم التقييم')));
    const active=Permits.filter((p:any)=>String(p.shipmentId||'')===sid && !['مرفوض','Rejected'].includes(String(p.status||'')));
    const permitsApproved=active.length>0 && active.every((p:any)=>['تمت الموافقة','Approved'].includes(String(p.status||'')));
    return hasAssessment && permitsApproved;
  });
  return `<div class="page-header"><div><h2>الحسابات الجمركية</h2><p class="page-subtitle">تحصيل الرسوم الجمركية داخل إدارة الجمارك. لا يصدر الإفراج النهائي إلا بعد اكتمال السداد.</p></div></div>
  <section class="card-box"><h3>إصدار فاتورة الرسوم الجمركية</h3><form id="customs-finance-invoice-form" class="manifest-form"><label>الشحنة<select name="shipment_number" required><option value="">اختر شحنة تم تقييمها</option>${candidates.map((sh:any)=>{const sid=String(sh.shipment_number||sh.id);return `<option value="${escapeHtml(sid)}">${escapeHtml(sid)} — ${escapeHtml(String(sh.goods_description||''))}</option>`}).join('')}</select></label><button class="primary-btn" type="submit">إصدار الفاتورة الجمركية</button></form></section>
  <section class="card-box"><h3>تحصيل الرسوم الجمركية</h3><form id="customs-finance-payment-form" class="manifest-form"><label>الفاتورة<select id="customs-invoice-select" name="invoice_number" required><option value="">جاري تحميل الفواتير...</option></select></label><label>طريقة الدفع<select name="method"><option value="Cash">نقدي</option></select></label><label>المبلغ<input name="amount" type="number" min="0.01" step="0.01" required></label><label>ملاحظات<input name="notes"></label><button class="primary-btn" type="submit">تحصيل وإصدار إيصال</button></form></section>
  <section class="card-box"><h3>فواتير الرسوم الجمركية</h3><div class="table-wrap"><table><thead><tr><th>رقم الفاتورة</th><th>الشحنة</th><th>إجمالي الرسوم</th><th>المدفوع</th><th>المتبقي</th><th>الحالة</th></tr></thead><tbody id="customs-invoices-body"><tr><td colspan="6">جاري التحميل...</td></tr></tbody></table></div></section>
  <section class="card-box"><h3>سجل الإيصالات الجمركية</h3><div class="table-wrap"><table><thead><tr><th>رقم الإيصال</th><th>الفاتورة</th><th>الشحنة</th><th>المبلغ</th><th>الموظف</th><th>التاريخ</th><th>الإيصال</th></tr></thead><tbody id="customs-payments-body"><tr><td colspan="7">جاري التحميل...</td></tr></tbody></table></div></section>`;
}

function renderShipmentArchivePage(): string {
  const shipments = Array.isArray(detailedShipments) ? detailedShipments : [];
  const rows = shipments.map((sh:any) => {
    const sid = String(sh.shipment_number || sh.id || '');
    const mid = String(sh.manifest_id || '');
    const manifest:any = Manifests.find(m => m.id === mid);
    const permits:any[] = Permits.filter(p => p.shipmentId === sid || (!p.shipmentId && p.manifestId === mid));
    const inspections:any[] = Inspections.filter(i => i.shipmentId === sid);
    const assessments:any[] = CustomsAssessments.filter(a => a.shipmentId === sid);
    const exits:any[] = ExitPermits.filter(e => e.shipmentId === sid);
    const permitDocs = permits.flatMap((p:any) => (Array.isArray(p.attachments) ? p.attachments : []).map((a:any) => `<a target="_blank" rel="noopener" href="${escapeHtml(a.url || '')}">${escapeHtml(a.original_name || a.filename || 'مستند تصريح')}</a>`));
    const inspectionDocs = inspections.flatMap((i:any) => (Array.isArray(i.attachments) ? i.attachments : []).map((a:any) => `<a target="_blank" rel="noopener" href="${escapeHtml(String(a.url || '').replace('/uploads/', '/inspection-files/'))}">${escapeHtml(a.original_name || a.filename || 'مستند معاينة')}</a>`));
    const section = (title:string, body:string) => `<div class="archive-section"><strong>${title}</strong><div>${body || 'لا توجد سجلات مسجلة'}</div></div>`;
    const details = [
      section('المانيفست', `رقم المانيفست: ${escapeHtml(mid)} · السفينة: ${escapeHtml(manifest?.vessel || '—')} · الرحلة: ${escapeHtml(manifest?.voyage || '—')} · الحالة: ${escapeHtml(manifest?.status || '—')}`),
      section('التصاريح', permits.map((p:any)=>`<p> ${escapeHtml(p.permitType || '')} — ${escapeHtml(p.authority || '')} — ${escapeHtml(p.permitNumber || '')} — ${escapeHtml(p.status || '')}</p>`).join('') + permitDocs.join(' · ')),
      section('المعاينة', inspections.map((i:any)=>`<p>النتيجة: ${escapeHtml(i.result)} · المفتش: ${escapeHtml(i.inspector)} · التاريخ: ${escapeHtml(i.inspectionDate)} · الشهادة: ${escapeHtml(i.certificateNumber || '—')}</p><p>${escapeHtml(i.notes || '')}</p>`).join('') + inspectionDocs.join(' · ')),
      section('التقييم الجمركي', assessments.map((a:any)=>`<p>HS Code: ${escapeHtml(a.hsCode)} · القيمة المعلنة: ${escapeHtml(String(a.goodsValue))} ${escapeHtml(a.currency)} · القيمة المعتمدة: ${escapeHtml(String(a.customsValue))} · الرسوم: ${escapeHtml(String(a.customsDuty))} · التاريخ: ${escapeHtml(a.assessmentDate)}</p>`).join('')),
      section('الإفراج الجمركي وإذن الخروج', exits.map((e:any)=>`<p>إذن الخروج: ${escapeHtml(e.id)} · التاريخ: ${escapeHtml(e.issueDate)} · الحالة: ${escapeHtml(e.status)}</p>`).join('') + (sh.final_release_number ? `<p>الإفراج النهائي: ${escapeHtml(String(sh.final_release_number))}</p>` : ''))
    ].join('');
    return `<details class="archive-shipment" data-archive-search="${escapeHtml(`${sid} ${mid} ${sh.goods_type || ''} ${manifest?.vessel || ''}`.toLowerCase())}"><summary><strong>${escapeHtml(sid)}</strong> — المانيفست ${escapeHtml(mid)} — ${escapeHtml(sh.goods_type || sh.goods_description || 'بضاعة')}</summary><div class="archive-details">${details}</div></details>`;
  }).join('');
  return `<div class="page-header"><div><h2>الأرشيف الإلكتروني للشحنات</h2><p class="page-subtitle">ملف موحد لسجلات الشحنة وإجراءاتها المتاحة حسب صلاحيات حسابك.</p></div></div><section class="card-box"><label>ابحث برقم الشحنة أو المانيفست أو نوع البضاعة أو اسم السفينة<input id="shipment-archive-search" type="search" placeholder="اكتب كلمة البحث..."></label><p class="form-note">افتح رقم الشحنة لعرض سجلات المانيفست والتصاريح والمعاينة والتقييم والإفراج.</p><div id="shipment-archive-list">${rows || '<p>لا توجد شحنات متاحة في الأرشيف.</p>'}</div></section>`;
}

function renderReportsPage(): string {
  const reportRows = backendReports.map(x => `<tr><td>${escapeHtml(x.report_title || '')}</td><td>${escapeHtml(x.report_type || '')}</td><td>${escapeHtml(x.manifest_id || '—')}</td><td>${escapeHtml(x.generated_by || '')}</td><td>${escapeHtml(x.summary_data || '')}</td><td>${escapeHtml(x.note || '—')}${x.note_updated_by ? `<small class="note-meta"> بواسطة ${escapeHtml(x.note_updated_by)} · ${escapeHtml(x.note_updated_at || '')}</small>` : ''}</td><td><button class="secondary-btn" data-action="edit-report-note" data-report-id="${escapeHtml(x.id)}">إضافة / تعديل ملاحظة</button></td></tr>`).join('');
  return `<div class="page-header"><div><h2>التقارير</h2><p class="page-subtitle">تقارير آلية محفوظة كسجلات، مع إمكانية إضافة ملاحظات إدارية.</p></div><button class="add-btn" data-action="generate-auto-report">إنشاء تقرير آلي الآن</button></div>
    <section class="card-box"><form id="report-form" class="manifest-form">
      <label>عنوان التقرير<input name="report_title" required placeholder="عنوان التقرير"></label>
      <label>نوع التقرير<select name="report_type"><option value="CustomsSummary">ملخص جمركي</option><option value="InspectionAudit">سجل التفتيش</option><option value="ManifestLog">سجل المانيفست</option><option value="General">عام</option></select></label>
      <label class="full-width">ملخص التقرير<textarea name="summary_data" rows="3" required></textarea></label>
      <button type="submit" class="add-btn">حفظ التقرير</button>
    </form></section>
    <section class="card-box"><h3>سجل التقارير (${backendReports.length})</h3><div class="table-wrap"><table><thead><tr><th>العنوان</th><th>النوع</th><th>المعرف الموحد</th><th>بواسطة</th><th>الملخص الآلي</th><th>الملاحظة اليدوية</th><th>الإجراء</th></tr></thead><tbody>${reportRows || '<tr><td colspan="7">لا توجد تقارير محفوظة.</td></tr>'}</tbody></table></div></section>`;
}
async function loadNotificationDirectory(): Promise<void> {
  const target = document.getElementById('notification-recipient-target') as HTMLSelectElement | null;
  if (!target) return;
  try { const response = await api.get<BackendUser[]>('/auth/directory'); directoryUsers = Array.isArray(response.data) ? response.data : []; populateNotificationRecipients(); }
  catch { target.innerHTML = '<option value="">تعذر تحميل الموظفين</option>'; }
}
function populateNotificationRecipients(): void {
  const type = (document.getElementById('notification-recipient-type') as HTMLSelectElement | null)?.value || 'individual';
  const target = document.getElementById('notification-recipient-target') as HTMLSelectElement | null;
  if (!target) return;
  const chosen = target.value;
  const others = directoryUsers.filter(u => u.username !== getUser()?.username);
  if (type === 'department') {
    const departments = [...new Set(others.map(u => u.department || 'غير محدد'))];
    target.innerHTML = '<option value="">اختر الإدارة</option>' + departments.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  } else {
    target.innerHTML = '<option value="">اختر الموظف</option>' + others.map(u => `<option value="${u.id}">${escapeHtml(u.username)} — ${escapeHtml(u.email)}</option>`).join('');
  }
  if (Array.from(target.options).some(option => option.value === chosen)) target.value = chosen;
}
function renderNotificationsPage(): string {
  return `<div class="page-header"><div><h2>الرسائل</h2><p class="page-subtitle">إرسال الرسائل ومتابعة سجلها.</p></div></div>
    <section class="card-box"><p class="form-note">الرسائل الداخلية متاحة، وإرسال البريد الحقيقي يحتاج إعداد SMTP في ملف البيئة.</p><form id="notification-form" class="manifest-form">
      <label>نوع المستلم<select name="recipient_type" id="notification-recipient-type"><option value="individual">موظف محدد</option><option value="department">إدارة كاملة</option></select></label>
      <label>الموظف / الإدارة<select name="recipient_target" id="notification-recipient-target" required><option value="">جاري تحميل قائمة الموظفين...</option></select></label>
      <label>القناة<select name="channel"><option value="System">داخل النظام</option><option value="Email">بريد إلكتروني فعلي</option></select></label>
      <label>عنوان الرسالة<input name="subject" required placeholder="موضوع الرسالة"></label>
      <label class="full-width">نص الرسالة<textarea name="message" rows="3" required></textarea></label>
      <button type="submit" class="add-btn">إرسال</button>
    </form></section>
    <section class="card-box"><h3>سجل الرسائل (${backendNotifications.length}) — غير المقروء: ${unreadNotifications}</h3><div class="table-wrap"><table><thead><tr><th>المرسل</th><th>إدارة المرسل</th><th>المستلم</th><th>إدارة المستلم</th><th>التاريخ والوقت</th><th>العنوان</th><th>الرسالة</th><th>القناة</th><th>الحالة</th><th>القراءة</th></tr></thead><tbody>${backendNotifications.map(x => `<tr><td>${escapeHtml(x.sender || '')}</td><td>${escapeHtml(x.sender_department || 'غير محدد')}</td><td>${escapeHtml(x.recipient_username || x.recipient || '')}</td><td>${escapeHtml(x.recipient_department || 'غير محدد')}</td><td>${escapeHtml(x.created_at || '')}</td><td>${escapeHtml(x.subject || '')}</td><td>${escapeHtml(x.message || '')}</td><td>${escapeHtml(x.channel || '')}</td><td>${escapeHtml(x.status || '')}</td><td>${x.is_read ? 'مقروء' : `<button class="secondary-btn" data-action="mark-notification-read" data-notification-id="${escapeHtml(x.id)}">تحديد كمقروء</button>`}</td></tr>`).join('') || '<tr><td colspan="10">لا توجد رسائل.</td></tr>'}</tbody></table></div></section>`;
}
function renderProfilePage(profile: any = {}): string {
  const image = profile.profile_image || '';
  const roleLabels: Record<string, string> = { Admin: 'مدير النظام', admin: 'مدير النظام', Inspector: 'مفتش الجمارك', inspector: 'مفتش الجمارك', CustomsOfficer: 'المخلّص الجمركي', 'customs-officer': 'المخلّص الجمركي', Port: 'موظف الميناء', port: 'موظف الميناء', Accountant: 'محاسب', accountant: 'محاسب' };
  const roleLabel = roleLabels[profile.role] || profile.role || 'مستخدم النظام';
  const isPrimary = Boolean(profile.is_primary_admin);
  return `<div class="page-header profile-page-heading"><div><span class="profile-eyebrow">حسابي</span><h2>الملف الشخصي</h2><p class="page-subtitle">إدارة معلوماتك الشخصية وإعدادات أمان الحساب من مكان واحد.</p></div><span class="profile-status"><i></i> حساب نشط</span></div>
  <form id="profile-form" class="profile-layout">
    <section class="profile-identity-card">
      <div class="profile-cover"></div><div class="profile-identity-content">
        <div class="profile-avatar-wrap"><img id="profile-preview" src="${escapeHtml(image)}" alt="الصورة الشخصية" ${image ? '' : 'style="display:none"'}><span id="profile-avatar-placeholder" ${image ? 'hidden' : ''}>👤</span></div>
        <h3>${escapeHtml(profile.username || 'مستخدم النظام')}</h3><p>${escapeHtml(profile.email || '')}</p><span class="profile-role-chip">${escapeHtml(roleLabel)}</span>
        <label class="profile-upload-btn" for="profile-image">📷 تغيير الصورة الشخصية</label><input type="file" id="profile-image" accept="image/png,image/jpeg,image/webp" hidden>
        <small class="profile-help">PNG أو JPG أو WEBP · بحد أقصى 2 ميجابايت</small>
      </div>
    </section>
    <div class="profile-details-column">
      <section class="profile-panel"><div class="profile-panel-heading"><span class="profile-panel-icon">♙</span><div><h3>المعلومات الأساسية</h3><p>البيانات المرتبطة بحسابك في النظام</p></div></div>
        <div class="profile-fields-grid"><label>اسم المستخدم<input name="username" value="${escapeHtml(profile.username || '')}" required ${isPrimary ? 'readonly' : ''}></label><label>البريد الإلكتروني<input name="email" type="email" value="${escapeHtml(profile.email || '')}" required ${isPrimary ? 'readonly' : ''}></label></div>
        ${isPrimary ? '<p class="profile-protected-note">حساب المدير الأساسي محمي؛ لا يمكن تغيير اسم المستخدم أو البريد الإلكتروني.</p>' : ''}
      </section>
      <section class="profile-panel"><div class="profile-panel-heading"><span class="profile-panel-icon security">♧</span><div><h3>أمان الحساب</h3><p>أدخل كلمة المرور الحالية قبل تعيين كلمة مرور جديدة</p></div></div>
        <label class="profile-password-field">كلمة المرور الحالية<input name="current_password" type="password" autocomplete="current-password" placeholder="مطلوبة عند تغيير كلمة المرور"></label>
        <label class="profile-password-field">كلمة المرور الجديدة<input name="password" type="password" minlength="8" autocomplete="new-password" placeholder="اتركي الحقلين فارغين إذا لم ترغبي في التغيير"></label><small class="profile-help">يجب ألا تقل كلمة المرور الجديدة عن 8 أحرف، وسيتم التحقق من كلمة المرور الحالية في الخادم.</small>
      </section>
      <div class="profile-actions"><span>تحقق من من صحة البيانات قبل الحفظ.</span><button class="primary-btn" type="submit">حفظ التغييرات</button></div>
    </div>
  </form>`;
}

function renderCustomsDepartmentPage(sectionId: string, heading: string, includeAssessmentHistory = false): string {
  const dashboard = document.createElement('template');
  dashboard.innerHTML = renderDashboard(getUser() as SessionUser);
  const section = dashboard.content.querySelector<HTMLElement>(`#${sectionId}`);
  if (!section) return `<section class="card-box"><h2>${escapeHtml(heading)}</h2><p>تعذر تحميل شاشة الإدارة.</p></section>`;
  const body = section.outerHTML;
  const registerButton = includeAssessmentHistory ? '<button class="primary-btn" data-action="open-assessment-register">عرض سجل التقييمات</button>' : '';
  return `<div class="page-header"><div><h2>${escapeHtml(heading)}</h2><p class="page-subtitle">شاشة مستقلة لإجراءات هذه الإدارة.</p></div>${registerButton}</div>${body}`;
}

function renderCustomsAssessmentRegisterPage(): string {
  const visible = assessmentStatusFilter === 'all' ? CustomsAssessments : CustomsAssessments.filter(x=>x.status===assessmentStatusFilter);
  const rows = visible.map(item => `<tr><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.shipmentId || '—')} / ${escapeHtml(item.manifestId)}</td><td>${escapeHtml(item.goodsDescription)}</td><td>${escapeHtml(item.tariffGroupLabel)}</td><td>${escapeHtml(item.hsCode || '—')}</td><td>${item.quantity}</td><td>${item.customsValue} ${escapeHtml(item.currency)}</td><td>${item.dutyRate}%</td><td>${item.customsDuty} ${escapeHtml(item.currency)}</td><td><span class="status-pill ${statusClass(item.status)}">${escapeHtml(item.status)}</span></td></tr>`).join('');
  return `<div class="page-header"><div><h2>سجل التقييمات الجمركية</h2><p class="page-subtitle">سجل مستقل عن نموذج التقييم، مع تصفية السجلات حسب حالتها.</p></div><button class="secondary-btn" data-action="back-to-assessment">العودة لإدخال التقييم</button></div>
  <div class="record-status-tabs"><button data-action="assessment-filter" data-filter="all" class="${assessmentStatusFilter==='all'?'active':''}">الكل (${CustomsAssessments.length})</button><button data-action="assessment-filter" data-filter="تم التقييم" class="${assessmentStatusFilter==='تم التقييم'?'active':''}">تم التقييم (${CustomsAssessments.filter(x=>x.status==='تم التقييم').length})</button><button data-action="assessment-filter" data-filter="قيد المراجعة" class="${assessmentStatusFilter==='قيد المراجعة'?'active':''}">قيد المراجعة (${CustomsAssessments.filter(x=>x.status==='قيد المراجعة').length})</button></div>
  <section class="card-box"><div class="table-wrap"><table><thead><tr><th>رقم التقييم</th><th>الشحنة / المانيفست</th><th>البضاعة</th><th>فئة التعريفة</th><th>HS Code</th><th>الكمية</th><th>القيمة الجمركية</th><th>نسبة الرسوم</th><th>الرسوم المستحقة</th><th>الحالة</th></tr></thead><tbody>${rows||'<tr><td colspan="10">لا توجد تقييمات في الحالة المحددة.</td></tr>'}</tbody></table></div></section>`;
}

function renderActivityLogsPage(): string {
  const allRows = backendActivityLogs.length ? backendActivityLogs : ActivityLogs;
  const from = (document.getElementById('activity-from') as HTMLInputElement | null)?.value || '';
  const to = (document.getElementById('activity-to') as HTMLInputElement | null)?.value || '';
  const username = ((document.getElementById('activity-user') as HTMLInputElement | null)?.value || '').trim().toLowerCase();
  const rows = allRows.filter(x => { const d = String(x.date || '').slice(0,10); return (!from || d >= from) && (!to || d <= to) && (!username || `${x.username||''} ${x.name||''}`.toLowerCase().includes(username)); });
  return `<div class="page-header"><div><h2>سجل نشاط المستخدمين</h2><p class="page-subtitle">ابحث باسم المستخدم أو حدّد فترة زمنية، ويمكن استخدام الشرطين معاً.</p></div></div><section class="card-box"><div class="manifest-form"><label>اسم المستخدم<input id="activity-user" placeholder="اكتب اسم المستخدم" value="${escapeHtml(username)}"></label><label>من تاريخ<input id="activity-from" type="date" value="${escapeHtml(from)}"></label><label>إلى تاريخ<input id="activity-to" type="date" value="${escapeHtml(to)}"></label><button class="secondary-btn" data-action="filter-activity">بحث</button><button class="secondary-btn" data-action="clear-activity">مسح التصفية</button></div><h3>النتائج: ${rows.length} من ${allRows.length}</h3><div class="table-wrap"><table><thead><tr><th>المستخدم</th><th>نوع العملية</th><th>التفاصيل</th><th>التاريخ والوقت</th></tr></thead><tbody>${rows.map(x => `<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.action)}</td><td>${escapeHtml(x.details)}</td><td>${escapeHtml(Number.isNaN(new Date(x.date).getTime()) ? x.date : new Date(x.date).toLocaleString('ar'))}</td></tr>`).join('') || '<tr><td colspan="4">لا توجد عمليات مطابقة.</td></tr>'}</tbody></table></div></section>`;
}

const views: Record<string, string> = {

'/users': `
  <div class="page-header">
    <div>
      <h2>إدارة المستخدمين</h2>
      <p class="page-subtitle">
        إدارة حسابات مستخدمي نظام الموانئ والجمارك.
      </p>
    </div>

    <button class="primary-btn" id="add-user-btn">
      + إضافة مستخدم
    </button>
  </div>

  <section class="stats-grid">
    <article class="stat-card">
      <div>
        <h3>إجمالي المستخدمين</h3>
        <strong id="users-total">0</strong>
      </div>
    </article>
  </section>

  <section class="card-box">
    <div class="panel-heading">
      <h3>المستخدمون المسجلون</h3>
    </div>

    <div class="users-filters">

  <input
    type="text"
    id="user-search"
    placeholder="ابحثي باسم المستخدم أو البريد الإلكتروني..."
  />

  <select id="user-role-filter">
    <option value="">جميع الأدوار</option>
    <option value="admin">مدير النظام</option>
    <option value="customs-officer">المخلّص الجمركي</option>
    <option value="inspector">مفتش الجمارك</option>
    <option value="port">موظف الميناء</option>
    <option value="accountant">محاسب</option>
  </select>

  <select id="user-status-filter">
    <option value="">جميع الحالات</option>
    <option value="active">نشط</option>
    <option value="inactive">معطّل</option>
  </select>

</div>

    <div class="table-wrapper">
      <table>
        <thead>
          <tr>
            <th>البريد الإلكتروني</th>
            <th>اسم المستخدم</th>
            <th>الدور الوظيفي</th>
            <th>الإدارة</th>
            <th>الحالة</th>
            <th>الإجراءات</th>
          </tr>
        </thead>

       <tbody id="users-table-body">
          ${userRows}
        </tbody>
      </table>
    </div>
  </section>
`,

  '/reports': `
    <div class="page-header">
      <div>
        <h2>التقارير</h2>
        <p class="page-subtitle">تقارير وملخصات العمليات الجمركية.</p>
      </div>
    </div>
    <section class="card-box">
      <h3>ملخص العمليات</h3>
      <p>إجمالي المانيفست: ${Manifests.length}</p>
      <p>إجمالي المعاينات: ${Inspections.length}</p>
      <p>إجمالي التصاريح: ${Permits.length}</p>
    </section>
  `,

    '/activity-logs': `
    <div class="page-header">
      <div>
        <h2>سجل نشاط المستخدمين</h2>
        <p class="page-subtitle">
          متابعة جميع العمليات التي تتم داخل النظام.
        </p>
      </div>
    </div>

    <section class="card-box">
      <h3>إجمالي العمليات: ${ActivityLogs.length}</h3>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>المستخدم</th>
              <th>نوع العملية</th>
              <th>التفاصيل</th>
              <th>التاريخ والوقت</th>
            </tr>
          </thead>
          <tbody>
            ${ActivityLogs.map(log => `
              <tr>
                <td>${escapeHtml(log.name)}</td>
                <td>${escapeHtml(log.action)}</td>
                <td>${escapeHtml(log.details)}</td>
                <td>${escapeHtml(log.date)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `,

  '/notifications': `
    <div class="page-header">
      <div>
        <h2>خدمة الرسائل</h2>
        <p class="page-subtitle">متابعة الرسائل المرسلة والمستلمة داخل النظام.</p>
      </div>
    </div>
    <section class="card-box">
      لا توجد رسائل جديدة حالياً.
    </section>
  `

  
};


async function loadProfilePage(): Promise<void> {
  try {
    const r = await api.get('/auth/profile');
    const unchanged = JSON.stringify(r.data) === JSON.stringify(lastProfile) && Boolean(document.getElementById('profile-form'));
    lastProfile = r.data;
    const content = document.getElementById('app-content');
    if (content && !unchanged && !formDirty && window.location.pathname === '/profile') content.innerHTML = renderProfilePage(r.data);
  }
  catch (e:any) { const content = document.getElementById('app-content'); if (content) content.innerHTML = `<section class="card-box">${escapeHtml(e?.response?.data?.detail || 'تعذر تحميل الملف الشخصي')}</section>`; }
}

document.addEventListener('change', async (event) => {
  const input = event.target as HTMLInputElement;
  if (input.id !== 'profile-image' || !input.files?.[0]) return;
  const file = input.files[0];
  if (file.size > 2 * 1024 * 1024) { alert('حجم الصورة يجب ألا يتجاوز 2 ميجابايت.'); input.value=''; return; }
  const reader = new FileReader(); reader.onload = () => { const img = document.getElementById('profile-preview') as HTMLImageElement | null; const placeholder = document.getElementById('profile-avatar-placeholder'); if (img) { img.src = String(reader.result); img.style.display='block'; } if (placeholder) placeholder.hidden=true; }; reader.readAsDataURL(file);
});

document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };
  if (target.id === 'finance-shipment-select') { const sel=target as HTMLSelectElement; const field=document.getElementById('finance-manifest-field') as HTMLInputElement|null; if(field) field.value=sel.selectedOptions[0]?.dataset.manifest||''; }
  if (target.id === 'finance-invoice-select') { const sel=target as HTMLSelectElement; const option=sel.selectedOptions[0]; const shipment=option?.dataset.shipment||''; const label=document.getElementById('finance-invoice-shipment-hint'); if(label) label.textContent=shipment ? `الفاتورة تخص الشحنة: ${shipment}` : ''; }
  if (target instanceof HTMLSelectElement && target.closest('#finance-payment-form') && target.name === 'method') { const electronic=target.value==='Electronic'; const ref=document.getElementById('finance-bank-reference') as HTMLInputElement|null; const file=document.getElementById('finance-payment-attachment') as HTMLInputElement|null; const wrap=document.getElementById('finance-payment-attachment-wrap') as HTMLElement|null; if(ref){ref.disabled=!electronic; if(!electronic) ref.value='';} if(file){file.disabled=!electronic; if(!electronic) file.value='';} if(wrap) wrap.style.opacity=electronic?'1':'0.5'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(cv && gv){cv.value=String(selected?.goods_value ?? '');} }
  if (target.id === 'valuation-mode') { const mode=(target as HTMLSelectElement).value; const wrap=document.getElementById('valuation-reason-wrap'); const reason=document.getElementById('valuation-reason') as HTMLTextAreaElement|null; const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(wrap)wrap.style.display=mode==='adjusted'?'':'none'; if(reason)reason.required=mode==='adjusted'; if(mode==='declared' && cv && gv)cv.value=gv.value; }
  if (target.id === 'permit-form' || target.name === 'shipmentId') { const selected = detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===((target as HTMLSelectElement).value)); const goods = document.getElementById('permit-goods-description') as HTMLInputElement|null; if(goods) goods.value = selected?.goods_type || selected?.goods_description || ''; }
  if (target.id === 'deposit-shipment-select') { const manifestField=document.getElementById('deposit-manifest-field') as HTMLInputElement|null; if(manifestField) manifestField.value=(target as HTMLSelectElement).selectedOptions[0]?.dataset.manifest||''; }
  if (target.id === 'finance-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const currency=document.getElementById('finance-invoice-currency') as HTMLInputElement|null; if(currency) currency.value=selected?.currency==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const goodsValueField=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); const customsValueField=document.getElementById('customs-value-input') as HTMLInputElement|null; if(goodsValueField) goodsValueField.value=String(selected?.goods_value ?? ''); if(customsValueField && (document.getElementById('valuation-mode') as HTMLSelectElement|null)?.value!=='adjusted') customsValueField.value=String(selected?.goods_value ?? ''); const currency=document.getElementById('assessment-currency') as HTMLInputElement|null; const currencyCode=document.getElementById('assessment-currency-code') as HTMLInputElement|null; const code=String(selected?.currency||'SDG').toUpperCase(); if(currency) currency.value=code==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; if(currencyCode) currencyCode.value=code; }
  if (target.id === 'inspection-shipment-select') {
    const select = target as HTMLSelectElement;
    const manifestField = document.getElementById('inspection-manifest-field') as HTMLInputElement | null;
    const selected = select.selectedOptions[0];
    if (manifestField) manifestField.value = selected?.dataset.manifest || '';
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement; if (form.id !== 'profile-form') return; event.preventDefault();
  const file = (document.getElementById('profile-image') as HTMLInputElement | null)?.files?.[0];
  const img = document.getElementById('profile-preview') as HTMLImageElement | null;
  const username = String(new FormData(form).get('username') || '').trim();
  const email = String(new FormData(form).get('email') || '').trim();
  const password = String(new FormData(form).get('password') || '');
  const current_password = String(new FormData(form).get('current_password') || '');
  if (password && !current_password) { alert('أدخل كلمة المرور الحالية أولاً.'); return; }
  let profile_image: string | null | undefined = undefined;
  if (file) profile_image = img?.src || null;
  else if (img?.src && img.src.startsWith('data:')) profile_image = img.src;
  try {
    const r = await api.patch('/auth/profile', { username, email, current_password: current_password || null, password: password || null, ...(profile_image !== undefined ? {profile_image} : {}) });
    if (r.data.access_token) localStorage.setItem('auth_token', r.data.access_token);
    const session = getUser(); if (session) { session.username=username; session.name=username; localStorage.setItem('auth_user', JSON.stringify(session)); }
    logActivity('تحديث الملف الشخصي', 'قام المستخدم بتحديث بيانات حسابه'); alert('تم تحديث الملف الشخصي بنجاح.'); await loadProfilePage();
  } catch (e:any) { alert(e?.response?.data?.detail || 'تعذر تحديث الملف الشخصي.'); }
});

function updateNotificationBadge(): void {
  const badge = document.getElementById('notification-count');
  if (!badge) return;
  badge.textContent = String(unreadNotifications);
  badge.hidden = unreadNotifications <= 0;
}

const INACTIVITY_MS = 20 * 60 * 1000;
const WARNING_MS = 60 * 1000;
let lastUserActivity = Date.now();
let lastTokenRefresh = Date.now();
let tokenRefreshInProgress = false;
let inactivityWarningShown = false;
let inactivityInterval: number | undefined;
function performLogout(reason = 'manual'): void {
  const user = getUser();
  if (user) logActivity('تسجيل خروج', reason === 'timeout' ? 'تم تسجيل الخروج تلقائياً بسبب عدم النشاط' : `قام المستخدم ${user.name} بتسجيل الخروج من النظام`);
  localStorage.removeItem('auth_user'); localStorage.removeItem('auth_token');
  lastGoodRows = {}; lastProfile = null; backendUsers = [];
  const warning = document.getElementById('session-warning'); if (warning) warning.style.display = 'none';
  window.history.pushState({}, '', '/'); router();
}
function markUserActivity(): void {
  if (!getUser()) return;
  lastUserActivity = Date.now();
  localStorage.setItem('smartport_last_activity', String(lastUserActivity)); // shared between tabs
  if (inactivityWarningShown) { const warning = document.getElementById('session-warning'); if (warning) warning.style.display = 'none'; inactivityWarningShown = false; }
}
// Background refresh must not redraw the page while a form holds unsaved input.
let formDirty = false;
const markFormDirty = (event: Event) => { const form = (event.target as HTMLElement).closest?.('form');
  if (form && form.id !== 'unified-search-form') formDirty = true; };
document.addEventListener('input', markFormDirty, true);
document.addEventListener('change', markFormDirty, true);
document.addEventListener('reset', () => { formDirty = false; }, true);
window.setInterval(() => { if (getUser() && !formDirty && window.location.pathname === '/voyages') router(); }, 60000);

function startInactivityMonitor(): void {
  if (inactivityInterval) window.clearInterval(inactivityInterval);
  const activeEvents = ['pointerdown','keydown','touchstart','click','wheel'];
  activeEvents.forEach(name => document.addEventListener(name, markUserActivity, {passive:true}));
  inactivityInterval = window.setInterval(() => {
    if (!getUser()) return;
    // Activity in any tab counts, so a forgotten tab does not sign out the one in use.
    const idle = Date.now() - Math.max(lastUserActivity, Number(localStorage.getItem('smartport_last_activity')) || 0);
    const warning = document.getElementById('session-warning');
    if (idle >= INACTIVITY_MS) performLogout('timeout');
    else if (idle >= INACTIVITY_MS - WARNING_MS && !inactivityWarningShown) { inactivityWarningShown = true; if (warning) warning.style.display = 'flex'; }
    else if (idle < INACTIVITY_MS - WARNING_MS && Date.now() - lastTokenRefresh >= 10 * 60 * 1000 && !tokenRefreshInProgress) {
      tokenRefreshInProgress = true;
      void api.post('/auth/refresh').then(response => {
        if (!response.data?.access_token) throw new Error('Refresh response did not include an access token');
        localStorage.setItem('auth_token', response.data.access_token);
        lastTokenRefresh = Date.now();
      }).catch((error:any) => {
        if ([401, 403].includes(Number(error?.response?.status))) {
          performLogout('expired');
        } else {
          // Keep the session on temporary network/service failures and retry in about one minute.
          console.warn('Session refresh temporarily failed; keeping the current session.', error);
          lastTokenRefresh = Date.now() - 9 * 60 * 1000;
        }
      }).finally(() => { tokenRefreshInProgress = false; });
    }
  }, 5000);
}

let renderedDataSignature = '';
let lastProfile: any = null;

function buildPageHtml(path: string, user: SessionUser): string {
  let pageHtml: string;
  if (path === '/') pageHtml = renderDashboard(user);
  else if (path === '/customs-permits') pageHtml = renderCustomsDepartmentPage('customs-permits', 'إدارة التصاريح');
  else if (path === '/customs-assessment') pageHtml = renderCustomsDepartmentPage('customs-assessment', 'إدارة التعريفة والتقييم', true);
  else if (path === '/customs-assessment-register') pageHtml = renderCustomsAssessmentRegisterPage();
  else if (path === '/customs-accounts') pageHtml = renderCustomsAccountsPage();
  else if (path === '/general-review') pageHtml = renderCustomsDepartmentPage('general-review', 'الإدارة العامة والمراجعة النهائية');
  else if (path === '/inspection') pageHtml = renderInspectionsTable();
  else if (path === '/inspection-register') pageHtml = renderInspectionRegisterPage();
  else if (path === '/manifest') pageHtml = renderManifestsTable();
  else if (path === '/manifest-register') pageHtml = renderManifestRegisterPage();
  else if (path === '/voyages') pageHtml = renderVoyagesTodayPage();
  else if (path === '/shipment') pageHtml = renderShipmentManagementPage();
  else if (path === '/shipment-register') pageHtml = renderShipmentRegisterPage();
  else if (path === '/port') pageHtml = renderPortDashboard();
  else if (path === '/accounts') pageHtml = renderAccountsPage();
  else if (path === '/reports') pageHtml = renderReportsPage();
  else if (path === '/shipment-archive') pageHtml = renderShipmentArchivePage();
  else if (path === '/notifications') pageHtml = renderNotificationsPage();
  else if (path === '/activity-logs') pageHtml = renderActivityLogsPage();
  else if (path === '/profile') pageHtml = (lastProfile ? renderProfilePage(lastProfile) : '<section class="card-box">جاري تحميل الملف الشخصي...</section>');
  else pageHtml = views[path] || '<div class="card-box">الصفحة غير متاحة.</div>';
  return pageHtml;
}

function router(): void {
  formDirty = false;
  const user = getUser();
  const loginEl = document.getElementById('login-screen') as HTMLElement | null;
  const mainEl = document.getElementById('main-layout') as HTMLElement | null;

  if (!user) {
    if (loginEl) loginEl.style.display = 'grid';
    if (mainEl) mainEl.style.display = 'none';
    return;
  }

  if (loginEl) loginEl.style.display = 'none';
  if (mainEl) mainEl.style.display = 'flex';
  if (!operationalDataLoaded && !operationalDataLoading) {
    void loadOperationalData().then(() => { if (!['/users', '/profile'].includes(window.location.pathname)) router(); });
  }
  applyPermissions(user);

 const allowed = PERMISSIONS[user.role];
let path = window.location.pathname;

if (!allowed.includes(path)) {
  const defaultPages: Record<Role, string> = {
    admin: '/users',
    'customs-officer': '/',
    inspector: '/inspection',
    port: '/port',
    accountant: '/accounts'
  };

  path = defaultPages[user.role];
  window.history.replaceState({}, '', path);
}

  const pageHtml = buildPageHtml(path, user);
const content = document.getElementById('app-content');
if (content) content.innerHTML = pageHtml;
renderedDataSignature = dataSignature();
if (path === '/users' && backendUsers.length) renderBackendUsers(backendUsers);
if (path === '/') ['customs-permits','customs-assessment','general-review'].forEach(id => { const panel = content?.querySelector<HTMLElement>(`#${id}`); if (panel) panel.hidden = true; });
// اجعل أول حقل في نموذج الصفحة هو موضع التركيز عند فتح شاشة المخلص/الميناء.
{
  requestAnimationFrame(() => {
    const firstField = content?.querySelector<HTMLElement>('form input:not([type="hidden"]):not([disabled]), form select:not([disabled]), form textarea:not([disabled])');
    firstField?.focus({ preventScroll: true });
  });
}

if (path === '/users') {
  void loadUsersFromBackend();
}
if (path === '/notifications') void loadNotificationDirectory();
if (path === '/profile') void loadProfilePage();

  document.querySelectorAll<HTMLAnchorElement>('a[data-link]').forEach((anchor) => {
    anchor.classList.toggle('active', anchor.getAttribute('href') === path);
  });
}

// إظهار وإخفاء كلمة المرور
document.addEventListener('input', (event) => {
  const target = event.target as HTMLInputElement;
  if (target?.id === 'shipment-archive-search') {
    const q = target.value.trim().toLowerCase();
    document.querySelectorAll<HTMLElement>('#shipment-archive-list .archive-shipment').forEach(row => { row.hidden = !String(row.dataset.archiveSearch || '').includes(q); });
  }
});

document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement & { name?: string };

  if (target.closest('#toggle-password')) {
    const passwordInput = document.getElementById('password') as HTMLInputElement;
    const toggleButton = document.getElementById('toggle-password');

    if (!passwordInput || !toggleButton) return;

    if (passwordInput.type === 'password') {
      passwordInput.type = 'text';
      toggleButton.textContent = '🙈';
    } else {
      passwordInput.type = 'password';
      toggleButton.textContent = '👁️';
    }
  }
});


document.getElementById('login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();

  const input = (document.getElementById('username') as HTMLInputElement)
    .value.trim();

  const password = (document.getElementById('password') as HTMLInputElement)
    .value;

  const error = document.getElementById('login-error') as HTMLElement | null;

  try {
    // إرسال بيانات الدخول إلى الباك إند
    const response = await api.post<LoginResponse>(
      '/auth/login',
      {
        username: input,
        password: password
      }
    );

    const data = response.data;

    // تحويل الصلاحية إلى صيغة الفرونت إند
    const role = mapBackendRole(data.role);

    if (!data.access_token || !data.username) {
      throw new Error('استجابة تسجيل الدخول لا تحتوي على رمز الدخول أو اسم المستخدم.');
    }
    if (!role) {
      throw new Error(`الصلاحية المسجلة للحساب غير معروفة: ${String(data.role || 'غير محددة')}`);
    }

    if (error) error.style.display = 'none';

    // تجهيز بيانات المستخدم
    const sessionUser: SessionUser = {
      username: data.username,
      name: data.username,
      role: role
    };

    // حفظ بيانات الجلسة والتوكن
    localStorage.setItem('auth_user', JSON.stringify(sessionUser));
    localStorage.setItem('auth_token', data.access_token);
    (document.getElementById('password') as HTMLInputElement).value = '';
    lastUserActivity = Date.now(); lastTokenRefresh = Date.now(); startInactivityMonitor();

    // تسجيل عملية الدخول
    logActivity(
      'تسجيل دخول',
      `قام المستخدم ${data.username} بتسجيل الدخول إلى النظام`
    );

    // تحديد الصفحة حسب الصلاحية
    const firstPage =
      role === 'admin' ? '/users' :
      role === 'customs-officer' ? '/' :
      role === 'inspector' ? '/inspection' :
      '/port';

    window.history.pushState({}, '', firstPage);
    router();

  } catch (err: any) {
    if (error) {
      const serverDetail = err?.response?.data?.detail;
      const message = err?.message;
      error.textContent = typeof serverDetail === 'string'
        ? serverDetail
        : (typeof message === 'string' && message !== 'Request failed with status code 401'
          ? message
          : 'اسم المستخدم أو كلمة المرور غير صحيحة، أو خدمة المصادقة غير متاحة.');
      error.style.display = 'block';
    }

    // Do not log authentication request details or credentials.
  }
});


document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };
  if (target.id === 'notification-recipient-type') populateNotificationRecipients();
  if (target.id === 'customs-shipment-select') {
    const select = target as HTMLSelectElement;
    const shipmentId = select.value;
    const shipment:any = detailedShipments.find(x => String(x.shipment_number || x.id) === shipmentId);
    const manifestId = select.selectedOptions[0]?.dataset.manifest || '';
    const hidden = document.getElementById('customs-manifest-id') as HTMLInputElement | null;
    if (hidden) hidden.value = manifestId;
    const form = document.getElementById('assessment-form');
    const set = (name:string, value:string) => { const el = form?.querySelector<HTMLInputElement>(`[name="${name}"]`); if (el) el.value = value; };
    set('goodsDescription', shipment?.goods_description || ''); set('hsCode', shipment?.hs_code || '');
    set('quantity', shipment?.quantity ? String(shipment.quantity) : '');
    set('goodsValue', shipment?.goods_value != null ? String(shipment.goods_value) : '');
    set('currency', shipment?.currency || 'USD');
    const note = form?.querySelector<HTMLElement>('[data-shipment-classification]');
    if (note) note.textContent = [shipment?.goods_type, shipment?.goods_category, shipment?.goods_item, shipment?.goods_specifications].filter(Boolean).join(' / ');
  }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(cv && gv){cv.value=String(selected?.goods_value ?? '');} }
  if (target.id === 'valuation-mode') { const mode=(target as HTMLSelectElement).value; const wrap=document.getElementById('valuation-reason-wrap'); const reason=document.getElementById('valuation-reason') as HTMLTextAreaElement|null; const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(wrap)wrap.style.display=mode==='adjusted'?'':'none'; if(reason)reason.required=mode==='adjusted'; if(mode==='declared' && cv && gv)cv.value=gv.value; }
  if (target.id === 'permit-form' || target.name === 'shipmentId') { const selected = detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===((target as HTMLSelectElement).value)); const goods = document.getElementById('permit-goods-description') as HTMLInputElement|null; if(goods) goods.value = selected?.goods_type || selected?.goods_description || ''; }
  if (target.id === 'finance-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const currency=document.getElementById('finance-invoice-currency') as HTMLInputElement|null; if(currency) currency.value=selected?.currency==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const goodsValueField=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); const customsValueField=document.getElementById('customs-value-input') as HTMLInputElement|null; if(goodsValueField) goodsValueField.value=String(selected?.goods_value ?? ''); if(customsValueField && (document.getElementById('valuation-mode') as HTMLSelectElement|null)?.value!=='adjusted') customsValueField.value=String(selected?.goods_value ?? ''); const currency=document.getElementById('assessment-currency') as HTMLInputElement|null; const currencyCode=document.getElementById('assessment-currency-code') as HTMLInputElement|null; const code=String(selected?.currency||'SDG').toUpperCase(); if(currency) currency.value=code==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; if(currencyCode) currencyCode.value=code; }
  if (target.id === 'inspection-shipment-select') {
    const select = target as HTMLSelectElement;
    const shipmentId = select.value;
    const shipment:any = detailedShipments.find(x => String(x.shipment_number || x.id) === shipmentId);
    const manifestId = select.selectedOptions[0]?.dataset.manifest || '';
    const manifestSelect = document.querySelector<HTMLInputElement>('#inspection-form input[name="manifestId"]');
    if (manifestSelect && manifestId) manifestSelect.value = manifestId;
    const summary = document.getElementById('inspection-shipment-summary');
    if (summary) summary.textContent = shipment ? `بيانات الشحنة: ${[shipment.goods_type, shipment.goods_category || shipment.commodity, shipment.goods_item, shipment.goods_description, shipment.goods_specifications, shipment.hs_code ? `HS ${shipment.hs_code} (${shipment.hs_code_status || 'بحاجة للمراجعة'})` : 'رمز HS غير محدد', `الكمية: ${shipment.quantity ?? '—'} ${shipment.quantity_unit || 'عدد'}`, `الوزن: ${shipment.weight ?? '—'} ${shipment.weight_unit || 'كجم'}`, shipment.goods_value != null ? `قيمة البضاعة: ${shipment.goods_value} ${shipment.currency || ''}` : 'قيمة البضاعة غير مسجلة'].filter(Boolean).join(' | ')}` : 'تُعرض بيانات البضاعة تلقائياً بعد اختيار الشحنة.';
  }
  if (target.id === 'shipment-goods-type') {
    const category = document.getElementById('shipment-goods-category') as HTMLSelectElement | null;
    const item = document.getElementById('shipment-goods-item') as HTMLSelectElement | null;
    const catalog:Record<string,Record<string,string[]>> = {
      'أدوية': {'مستحضرات طبية':['أدوية بشرية','أدوية بيطرية','لقاحات وأمصال','مستلزمات طبية']},
      'أثاث': {'أثاث منزلي':['كراسي','طاولات','أسرّة','خزائن'],'أثاث مكتبي':['مكاتب','كراسي مكتبية','وحدات حفظ']},
      'أجهزة إلكترونية': {'أجهزة حاسوب':['حواسيب محمولة','حواسيب مكتبية','شاشات'],'أجهزة اتصال':['هواتف','أجهزة شبكات','معدات اتصالات']},
      'مواد غذائية': {'حبوب ومنتجات زراعية':['قمح','ذرة','أرز','بقوليات'],'منتجات غذائية مصنعة':['معلبات','زيوت غذائية','سكر']},
      'مواد كيميائية': {'كيماويات صناعية':['مواد أولية','مذيبات','منظفات'],'كيماويات زراعية':['أسمدة','مبيدات']},
      'ملابس ومنسوجات': {'ملابس':['ملابس جاهزة','أقمشة'],'منسوجات':['مفروشات','خيوط']},
      'معدات وآلات': {'معدات صناعية':['آلات إنتاج','قطع غيار'],'معدات كهربائية':['مولدات','محولات','كابلات']},
      'مواد بناء': {'مواد إنشائية':['أسمنت','حديد تسليح','سيراميك'],'مواد تشطيب':['دهانات','أبواب ونوافذ']},
      'بضائع أخرى': {'تصنيف عام':['بضائع غير مدرجة']}};
    const groups = catalog[(target as HTMLSelectElement).value] || {};
    if (category) category.innerHTML = '<option value="">اختر التصنيف</option>' + Object.keys(groups).map(x=>`<option>${x}</option>`).join('');
    if (item) item.innerHTML = '<option value="">اختر التصنيف أولاً</option>';
  }
  if (target.id === 'shipment-goods-category') {
    const type = (document.getElementById('shipment-goods-type') as HTMLSelectElement | null)?.value || '';
    const categoryValue = (target as HTMLSelectElement).value;
    const catalog:Record<string,Record<string,string[]>> = {
      'أدوية': {'مستحضرات طبية':['أدوية بشرية','أدوية بيطرية','لقاحات وأمصال','مستلزمات طبية']}, 'أثاث': {'أثاث منزلي':['كراسي','طاولات','أسرّة','خزائن'],'أثاث مكتبي':['مكاتب','كراسي مكتبية','وحدات حفظ']},
      'أجهزة إلكترونية': {'أجهزة حاسوب':['حواسيب محمولة','حواسيب مكتبية','شاشات'],'أجهزة اتصال':['هواتف','أجهزة شبكات','معدات اتصالات']}, 'مواد غذائية': {'حبوب ومنتجات زراعية':['قمح','ذرة','أرز','بقوليات'],'منتجات غذائية مصنعة':['معلبات','زيوت غذائية','سكر']},
      'مواد كيميائية': {'كيماويات صناعية':['مواد أولية','مذيبات','منظفات'],'كيماويات زراعية':['أسمدة','مبيدات']}, 'ملابس ومنسوجات': {'ملابس':['ملابس جاهزة','أقمشة'],'منسوجات':['مفروشات','خيوط']}, 'معدات وآلات': {'معدات صناعية':['آلات إنتاج','قطع غيار'],'معدات كهربائية':['مولدات','محولات','كابلات']}, 'مواد بناء': {'مواد إنشائية':['أسمنت','حديد تسليح','سيراميك'],'مواد تشطيب':['دهانات','أبواب ونوافذ']}, 'بضائع أخرى': {'تصنيف عام':['بضائع غير مدرجة']}};
    const item = document.getElementById('shipment-goods-item') as HTMLSelectElement | null;
    const items = catalog[type]?.[categoryValue] || [];
    if (item) item.innerHTML = '<option value="">اختر الصنف</option>' + items.map(x=>`<option>${x}</option>`).join('');
  }
  if (target.id === 'assessment-tariff-group') {
    const select = target as HTMLSelectElement;
    const option = select.selectedOptions[0];
    const rateInput = document.getElementById('assessment-duty-rate') as HTMLInputElement | null;
    if (rateInput) rateInput.value = option?.dataset.rate ?? '';
  }
});

function renderManifestSearchResults(data: any): string {
  const rows = (title: string, items: any[], fields: string[]) => `<section class="search-result-section"><h4>${title} (${items.length})</h4><div class="table-wrap"><table><thead><tr>${fields.map(f=>`<th>${f}</th>`).join('')}</tr></thead><tbody>${items.map(item=>`<tr>${fields.map(f=>`<td>${escapeHtml(String(item[f] ?? item[f.toLowerCase()] ?? '—'))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${fields.length}">لا توجد إجراءات مسجلة.</td></tr>`}</tbody></table></div></section>`;
  if (!data || !data.manifest) return `<p>لم يتم العثور على منفيست مطابق. ${escapeHtml(data?.detail || '')}</p>`;
  const m=data.manifest;
  return `<div class="manifest-search-summary"><h3>المنفيست: ${escapeHtml(data.manifest_id || '—')}</h3><p>السفينة: ${escapeHtml(m.vessel_name || m.vessel || '—')} · الرحلة: ${escapeHtml(m.voyage_number || m.voyage || '—')} · الحالة: ${escapeHtml(m.status || '—')}</p><p>رقم الإفراج: ${escapeHtml(m.final_release_number || 'يُسجل لكل شحنة على حدة')}</p>${(data.shipment_releases || []).length ? `<p>إفراجات الشحنات: ${(data.shipment_releases || []).map((x:any)=>`${escapeHtml(x.shipment_number)}: ${escapeHtml(x.final_release_number || 'لم يصدر')}`).join(' · ')}</p>` : ''}</div>` +
    rows('إجراءات التفتيش', data.inspections || [], ['id','inspection_type','result','inspector','inspection_date']) +
    rows('التقييمات الجمركية', data.assessments || [], ['id','goods_description','hs_code','customs_duty','status']) +
    rows('التصاريح', data.goods_permits || [], ['id','permit_number','permit_type','status']) +
    rows('تصاريح الخروج', data.exit_permits || [], ['id','permit_number','status','issued_by']) +
    rows('التقارير', data.reports || [], ['report_title','report_type','generated_by','created_at']) +
    rows('الرسائل المرتبطة', data.notifications || [], ['recipient','message','status','created_at']);
}

document.getElementById('unified-search-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('unified-search-input') as HTMLInputElement | null;
  const id = input?.value.trim(); if (!id) return;
  const output = document.getElementById('search-results-content');
  const overlay = document.getElementById('search-results-overlay');
  if (output) output.textContent = 'جاري البحث في جميع الخدمات...';
  if (overlay) overlay.style.display = 'flex';
  try {
    const response = await api.get(`/search/${encodeURIComponent(id)}`);
    if (output) output.innerHTML = renderManifestSearchResults(response.data);
  } catch (error:any) { if (output) output.textContent = error?.response?.data?.detail || 'تعذر إكمال البحث الموحد.'; }
});
document.getElementById('close-search-results')?.addEventListener('click', () => { const overlay = document.getElementById('search-results-overlay'); if (overlay) overlay.style.display = 'none'; });

document.getElementById('logout-btn')?.addEventListener('click', () => performLogout('manual'));

document.getElementById('extend-session')?.addEventListener('click', () => { lastUserActivity = Date.now(); lastTokenRefresh = Date.now(); inactivityWarningShown = false; const warning = document.getElementById('session-warning'); if (warning) warning.style.display = 'none'; });
document.getElementById('end-session')?.addEventListener('click', () => performLogout('manual'));
startInactivityMonitor();

document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(cv && gv){cv.value=String(selected?.goods_value ?? '');} }
  if (target.id === 'valuation-mode') { const mode=(target as HTMLSelectElement).value; const wrap=document.getElementById('valuation-reason-wrap'); const reason=document.getElementById('valuation-reason') as HTMLTextAreaElement|null; const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(wrap)wrap.style.display=mode==='adjusted'?'':'none'; if(reason)reason.required=mode==='adjusted'; if(mode==='declared' && cv && gv)cv.value=gv.value; }
  if (target.id === 'permit-form' || target.name === 'shipmentId') { const selected = detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===((target as HTMLSelectElement).value)); const goods = document.getElementById('permit-goods-description') as HTMLInputElement|null; if(goods) goods.value = selected?.goods_type || selected?.goods_description || ''; }
  if (target.id === 'finance-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const currency=document.getElementById('finance-invoice-currency') as HTMLInputElement|null; if(currency) currency.value=selected?.currency==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const goodsValueField=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); const customsValueField=document.getElementById('customs-value-input') as HTMLInputElement|null; if(goodsValueField) goodsValueField.value=String(selected?.goods_value ?? ''); if(customsValueField && (document.getElementById('valuation-mode') as HTMLSelectElement|null)?.value!=='adjusted') customsValueField.value=String(selected?.goods_value ?? ''); const currency=document.getElementById('assessment-currency') as HTMLInputElement|null; const currencyCode=document.getElementById('assessment-currency-code') as HTMLInputElement|null; const code=String(selected?.currency||'SDG').toUpperCase(); if(currency) currency.value=code==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; if(currencyCode) currencyCode.value=code; }
  if (target.id === 'inspection-shipment-select') {
    const select = target as HTMLSelectElement;
    const manifestField = document.getElementById('inspection-manifest-field') as HTMLInputElement | null;
    const selected = select.selectedOptions[0];
    if (manifestField) manifestField.value = selected?.dataset.manifest || '';
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement;
  if (!(form instanceof HTMLFormElement)) return;
  const formId = form.id;
  if (!['fees-form', 'permit-form', 'assessment-form', 'inspection-form', 'manifest-form', 'shipment-form', 'notification-form', 'report-form', 'deposit-request-form', 'finance-invoice-form', 'finance-payment-form', 'customs-finance-invoice-form', 'customs-finance-payment-form', 'broker-assignment-form'].includes(formId)) return;
  event.preventDefault();
  const data = new FormData(form);
  const value = (key: string) => String(data.get(key) ?? '').trim();
  try {
    if (formId === 'broker-assignment-form') {
      const shipmentNumber = value('shipment_number');
      const brokerUserId = Number(value('broker_user_id'));
      if (!shipmentNumber || !brokerUserId || value('reason').length < 3) throw new Error('اختر المخلص واكتب سبب التغيير.');
      await api.patch(`/shipments/${encodeURIComponent(shipmentNumber)}/broker-assignment`, { broker_user_id: brokerUserId, reason: value('reason') });
      const modal = document.getElementById('broker-reassignment-modal'); if (modal) modal.style.display = 'none';
      await loadOperationalData(); router(); alert('تم تغيير المخلص وتسجيل العملية في سجل التعديلات.'); return;
    }
    if (formId === 'fees-form') {
      const modal = document.getElementById('fees-modal');
      const shipmentId = modal?.dataset.shipment || '';
      const current = detailedShipments.find((x:any) => String(x.shipment_number || x.id) === shipmentId);
      const selected = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="selected_services"]:checked'));
      if (!current || !selected.length) throw new Error('اختاري نوع خدمة واحداً على الأقل.');
      const serviceNames = ['مناولة الحاويات','الخدمات البحرية - قدوم ومغادرة','استخدام الرصيف','البضائع العامة','المركبات','المواشي','الأرضيات والتخزين','إعادة مناولة الحاوية','نقل الحاوية داخل الميناء','تحميل البضائع العامة','تفريغ البضائع العامة','تخزين البضائع العامة','خدمات ساحة إضافية'];
      const lines = selected.map(box => { const index=serviceNames.indexOf(box.value); const quantity=Number(value(`quantity_${index}`)); const days=Number(value(`days_${index}`)||1); const rate=Number(value(`rate_${index}`)); if(quantity<=0||days<=0||rate<=0) throw new Error(`تحققي من الكمية والأيام لبند ${box.value}.`); return {description:box.value,quantity,days,rate_sdg:rate,teu_factor:box.value==='مناولة الحاويات'?Number(value('teu_factor')||1):1}; });
      const response=await api.post('/finance/charges/batch',{shipment_number:shipmentId,manifest_id:String(current.manifest_id||''),lines});
      await loadOperationalData();
      logActivity('تسجيل رسوم الميناء', `تم تسجيل ${lines.length} خدمات للشحنة ${shipmentId} بإجمالي ${Number(response.data?.total_amount||0).toLocaleString('en-US')} جنيه`);
      alert(`تم تسجيل ${lines.length} خدمات بنجاح. الإجمالي: ${Number(response.data?.total_amount||0).toLocaleString('en-US')} جنيه سوداني. أصدري فاتورة الميناء لإرسالها إلى الحسابات المركزية.`);
      router(); return;
    }
    if (formId === 'permit-form') {
      const shipmentId = value('shipmentId');
      const selectedShipment = detailedShipments.find((x:any) => String(x.shipment_number || x.id) === shipmentId);
      if (!selectedShipment) throw new Error('اختر شحنة موجودة.');
      if (value('permitStatus') === 'Rejected' && !value('rejectionReason')) throw new Error('سبب الرفض إلزامي.');
      const manifestId = String(selectedShipment.manifest_id || '');
      const expiryDate = value('expiryDate');
      const nowLocal = new Date(); const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth()+1).padStart(2,'0')}-${String(nowLocal.getDate()).padStart(2,'0')}`;
      if (!expiryDate || expiryDate < today) throw new Error('تاريخ انتهاء التصريح لا يمكن أن يكون أقدم من تاريخ رفعه اليوم.');
      const file = form.querySelector<HTMLInputElement>('input[name="permitFile"]')?.files?.[0];
      if (!file) throw new Error('ارفعي ملف تصريح الجهة المختصة قبل الحفظ.');
      if (file.size > 10 * 1024 * 1024) throw new Error('حجم ملف التصريح يجب ألا يتجاوز 10 ميجابايت.');
      const response = await api.post('/customs/permits', {
        shipment_id: shipmentId, goods_description: value('goodsDescription'),
        permit_type: value('permitType'), authority: value('authority'), expiry_date: expiryDate, status: 'Pending', rejection_reason: ''
      });
      const permitId = response.data?.data?.id;
      if (!permitId) throw new Error('تم إنشاء التصريح لكن تعذر استلام معرفه لرفع الملف.');
      const body = new FormData(); body.append('file', file);
      await api.post(`/customs/permits/${encodeURIComponent(permitId)}/attachment`, body, {headers:{'Content-Type':'multipart/form-data'}});
      const desiredStatus = value('permitStatus');
      if (desiredStatus !== 'Pending') await api.patch(`/customs/permits/${encodeURIComponent(permitId)}/status`, {status:desiredStatus, rejection_reason:value('rejectionReason')});
      await loadOperationalData();
      logActivity('تسجيل تصريح بضاعة', `تم رفع تصريح للمانيفست ${manifestId}`);
      alert(`تم تسجيل التصريح ورفع المستند بنجاح.\nرقم التصريح: ${response.data?.data?.permit_number || 'تم الإنشاء'}`);
      form.reset(); router(); return;
    }
    if (formId === 'assessment-form') {
      const shipmentId = value('shipmentId');
      const selectedShipment = detailedShipments.find((x:any) => String(x.shipment_number || x.id) === shipmentId);
      const manifestId = selectedShipment ? String(selectedShipment.manifest_id) : value('manifestId');
      const quantity = Number(value('quantity'));
      const goodsValue = Number(value('goodsValue'));
      const customsValue = Number(value('customsValue'));
      const dutyRate = Number(value('dutyRate'));
      if (!Manifests.some(x => x.id === manifestId)) throw new Error('المانيفست المحدد غير موجود.');
      if (![quantity, goodsValue, customsValue, dutyRate].every(Number.isFinite) || quantity <= 0 || goodsValue <= 0 || customsValue <= 0 || dutyRate < 0 || dutyRate > 100) throw new Error('تحقق من من إدخال قيم رقمية صحيحة.');
      const response = await api.post('/customs/assessments', {
        manifest_id: manifestId, shipment_id: shipmentId, goods_description: value('goodsDescription'), tariff_group: value('tariffGroup'),
        goods_type: selectedShipment?.goods_type || null, goods_category: selectedShipment?.goods_category || selectedShipment?.commodity || null,
        goods_item: selectedShipment?.goods_item || null, goods_specifications: selectedShipment?.goods_specifications || null, hs_code: value('hsCode'),
        quantity, goods_value: goodsValue, currency: value('currency'), customs_value: customsValue, duty_rate: dutyRate,
        valuation_mode: value('valuationMode') || 'declared', valuation_reason: value('valuationReason') || null
      });
      await loadOperationalData();
      logActivity('تقييم جمركي', `تم حفظ تقييم جمركي للمانيفست ${manifestId}`);
      const saved = response.data?.data;
      alert(`تم حفظ التقييم في قاعدة البيانات.\nالرسوم المستحقة: ${saved?.customs_duty ?? (customsValue * dutyRate / 100)} ${value('currency')}`);
      form.reset(); router(); return;
    }
    if (formId === 'inspection-form') {
      const manifestId = value('manifestId');
      const shipmentId = value('shipmentId');
      const result = value('result');
      const certificateNumber = value('certificateNumber');
      if (result === 'مرفوض' && !value('notes')) throw new Error('اكتبي سبب رفض المعاينة في الملاحظات.');
      if (!Manifests.some(x => x.id === manifestId)) throw new Error('المانيفست المحدد غير موجود.');
      if (!shipmentId) throw new Error('أدخل رقم الشحنة.');
      // رقم شهادة المعاينة يُنشأ تلقائياً في خدمة التفتيش عند اعتماد نتيجة سليمة.
      const checks = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="inspection_checks"]:checked')).map(x => x.value);
      const created = await api.post('/inspections/', {
        cargo_id: shipmentId, manifest_id: manifestId,
        inspection_date: null, inspection_type: value('inspectionType'),
        discrepancies: value('discrepancies') || null, recommendation: value('recommendation') || null,
        status: result === 'سليم' ? 'Passed' : 'Failed', certificate_number: certificateNumber, notes: value('notes'), checklist: checks
      }, { headers: requireAuthHeaders() });
      const inspectionId = created.data?.data?.id;
      const files = form.querySelector<HTMLInputElement>('input[name="inspection_files"]')?.files;
      if (inspectionId && files?.length) {
        for (const file of Array.from(files)) { const body = new FormData(); body.append('file', file); await api.post(`/inspections/${inspectionId}/attachments`, body, { headers: { ...requireAuthHeaders(), 'Content-Type': 'multipart/form-data' } }); }
      }
      await loadOperationalData();
      logActivity('تسجيل معاينة', `تم تسجيل معاينة للمانيفست ${manifestId}`);
      alert('تم حفظ بيانات المعاينة في قاعدة البيانات.');
      form.reset(); router(); return;
    }
    if (formId === 'deposit-request-form') {
      const payload = { shipment_number:value('shipment_number'), manifest_id:value('manifest_id') || null, amount:Number(value('amount')), currency:value('currency'), reason:value('reason') };
      if (!Number.isFinite(payload.amount) || payload.amount <= 0) throw new Error('أدخل مبلغ أمانة صحيحاً.');
      const response = await api.post('/finance/deposits/request', payload, { headers: requireAuthHeaders() });
      logActivity('طلب أمانة', `طلب أمانة للشحنة ${payload.shipment_number}`);
      alert(`تم إرسال طلب الأمانة للحسابات. رقم السجل: ${response.data?.data?.id || ''}`); form.reset(); return;
    }
    if (formId === 'finance-invoice-form') throw new Error('إصدار فاتورة الميناء يتم من إدارة الميناء بعد الإفراج الجمركي، وليس من الحسابات.');
    if (formId === 'customs-finance-invoice-form') {
      const shipment_number=value('shipment_number');
      const response=await api.post('/customs-finance/invoices',{shipment_number});
      alert(`تم إصدار فاتورة الرسوم الجمركية: ${response.data?.data?.invoice_number||''}`);
      form.reset(); await loadCustomsAccountsData(); router(); return;
    }
    if (formId === 'customs-finance-payment-form') {
      const response=await api.post('/customs-finance/payments',{invoice_number:value('invoice_number'),method:value('method'),amount:Number(value('amount')),notes:value('notes')||null});
      alert(`تم التحصيل وإصدار الإيصال رقم: ${response.data?.data?.receipt_number||''}`);
      form.reset(); await loadCustomsAccountsData(); await loadOperationalData(); router(); return;
    }
    if (formId === 'finance-payment-form') {
      let attachmentUrl: string | null = null;
      const attachment = form.querySelector<HTMLInputElement>('input[name="payment_attachment"]')?.files?.[0];
      if (attachment) { const upload = new FormData(); upload.append('file', attachment); const uploaded = await api.post('/finance/payments/attachment', upload, {headers:{'Content-Type':'multipart/form-data'}}); attachmentUrl = uploaded.data?.attachment_url || null; }
      const payload = { invoice_number: value('invoice_number'), method: value('method'), amount: Number(value('amount')), reference_number: value('reference_number') || null, attachment_url: attachmentUrl, notes: value('notes') || null };
      if (payload.method === 'Electronic' && !payload.attachment_url) throw new Error('أرفق صورة إشعار التحويل الإلكتروني.');
      const response = await api.post('/finance/payments', payload);
      alert(response.data?.data?.status === 'PendingVerification' ? 'تم تسجيل الدفع الإلكتروني بانتظار التحقق من وصول المبلغ.' : 'تم تسجيل الدفع النقدي.'); form.reset(); void loadFinancePageData(); return;
    }
    if (formId === 'manifest-form') {
      const submittedDate = value('submittedAt'); const etaDate = value('eta').slice(0,10);
      if (!submittedDate || !etaDate || submittedDate >= etaDate) throw new Error('يجب أن يكون تاريخ تقديم المانيفست قبل تاريخ الوصول المتوقع.');
      const response = await api.post('/cargo/', {
        tracking_number: `MAN-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}`,
        vessel: value('vessel'), voyage: value('voyage'), agent: value('agent'),
        eta: value('eta'), reception_port: value('receptionPort'), destination: value('receptionPort'), submitted_at: value('submittedAt'), status: 'Pending'
      }, { headers: requireAuthHeaders() });
      await loadOperationalData();
      logActivity('إضافة مانيفست', `تم إنشاء المانيفست ${response.data?.tracking_number || response.data?.id}`);
      alert(`تم حفظ المانيفست في قاعدة البيانات.\nرقم المانيفست: ${response.data?.tracking_number || response.data?.id}`);
      form.reset(); router(); return;
    }
    if (formId === 'shipment-form') {
      const manifestId = value('manifestId');
      if (!Manifests.some(x => x.id === manifestId)) throw new Error('اختر مانيفستاً موجوداً.');
      const quantity = Number(value('quantity'));
      if (!Number.isInteger(quantity) || quantity <= 0) throw new Error('أدخل كمية صحيحة أكبر من صفر.');
      const brokerUserId = Number(value('brokerUserId'));
      const containersValue = value('containers');
      if (!brokerUserId) throw new Error('اختاري المخلص الجمركي المسؤول عن هذه الشحنة.');
      if (containersValue && (!Number.isInteger(Number(containersValue)) || Number(containersValue) <= 0)) throw new Error('أدخلي عدد حاويات صحيحاً للشحنة.');
      await api.post(`/cargo/${encodeURIComponent(manifestId)}/shipments`, {
        goods_description: value('goodsDescription'), goods_type: value('goodsType'), commodity: value('goodsType'),
        shipper: value('shipper') || null, consignee: value('consignee') || null,
        broker_user_id: Number(value('brokerUserId')), containers: value('containers') ? Number(value('containers')) : null,
        quantity, quantity_unit: value('quantityUnit') || 'عدد',
        weight: value('weight') ? Number(value('weight')) : null, weight_unit: value('weightUnit') || 'كجم',
        goods_value: value('goodsValue') ? Number(value('goodsValue')) : null,
        currency: value('currency') || 'USD'
      }, { headers: requireAuthHeaders() });
      // Wait for any refresh that started before the POST, then fetch again so the new row is included.
      if (operationalLoadPromise) await operationalLoadPromise;
      operationalDataLoaded = false;
      await loadOperationalData();
      logActivity('إضافة شحنة', `تمت إضافة شحنة إلى المانيفست ${manifestId}`);
      alert('تم حفظ الشحنة وربطها بالمانيفست بنجاح.');
      form.reset(); router(); return;
    }
    if (formId === 'notification-form') {
      const channel = value('channel') || 'System';
      const recipientType = value('recipient_type');
      const target = value('recipient_target');
      const targets = recipientType === 'department' ? directoryUsers.filter(u => (u.department || 'غير محدد') === target && u.username !== getUser()?.username) : directoryUsers.filter(u => String(u.id) === target);
      if (!targets.length) throw new Error('اختر موظفاً أو إدارة لديها موظفون نشطون.');
      const deliveries = await Promise.all(targets.map(async person => {
        const recipient = channel === 'Email' ? person.email : person.username;
        return api.post('/notifications/', { recipient, recipient_username: person.username, recipient_department: person.department || 'غير محدد', subject: value('subject'), message: value('message'), channel, status: 'Pending' });
      }));
      const failed = deliveries.filter(x => x.data?.data?.status === 'Failed').length;
      logActivity('إرسال رسالة', `تم إرسال رسالة إلى ${targets.length} مستلم/مستلمين`);
      alert(channel === 'Email' ? (failed ? `تم حفظ الرسائل، لكن فشل إرسال ${failed} رسالة. راجعي إعدادات SMTP.` : `تم إرسال البريد الإلكتروني إلى ${targets.length} مستلم بنجاح.`) : `تم إرسال الرسالة الداخلي إلى ${targets.length} مستلم.`);
      form.reset(); router(); return;
    }
    if (formId === 'report-form') {
      await api.post('/reports/', { report_title: value('report_title'), generated_by: getUser()?.username || 'unknown', report_type: value('report_type'), summary_data: value('summary_data'), note: '' });
      const freshReports = await api.get('/reports/'); backendReports = Array.isArray(freshReports.data) ? freshReports.data : backendReports;
      logActivity('إنشاء تقرير', `تم إنشاء التقرير ${value('report_title')}`);
      alert('تم حفظ التقرير في قاعدة البيانات.');
      form.reset(); router(); return;
    }
  } catch (error: any) {
    console.error(`Submit ${formId} failed`, error);
    alert(error?.response?.data?.detail || error?.message || 'تعذر حفظ البيانات في الخادم.');
  }
}); // نهاية مستمع submit الخاص بالنماذج

document.addEventListener('click', async (event) => {
 const target = (event.target as HTMLElement).closest<HTMLElement>(
  '[data-action], a[data-link], #add-user-btn, #toggle-add-user-password'
);

  if (!target) return;
  if (target.dataset.action === 'filter-activity') { router(); return; }
  if (target.dataset.action === 'clear-activity') { const u=document.getElementById('activity-user') as HTMLInputElement|null; const f=document.getElementById('activity-from') as HTMLInputElement|null; const t=document.getElementById('activity-to') as HTMLInputElement|null; if(u)u.value=''; if(f)f.value=''; if(t)t.value=''; router(); return; }
  if (target.dataset.action === 'manifest-details') {
    const id=target.dataset.manifest || ''; try { const res=await api.get(`/cargo/${encodeURIComponent(id)}/details`); const sh=res.data?.shipments||[]; const names=sh.map((x:any)=>`${x.shipment_number} — ${x.goods_description||'—'}`).join('\n'); alert(`المانيفست: ${id}\nعدد الشحنات: ${sh.length}\n\nأرقام الشحنات:\n${names || 'لا توجد شحنات مرتبطة بهذا المانيفست.'}`); } catch(e:any) { alert(e?.response?.data?.detail||'تعذر تحميل تفاصيل المانيفست.'); } return;
  }

  const link = target.closest<HTMLAnchorElement>('a[data-link]');
  if (link) {
    event.preventDefault();
    const href = link.getAttribute('href');
    const user = getUser();
    if (href && user && PERMISSIONS[user.role].includes(href) && href !== window.location.pathname) {
      window.history.pushState({}, '', href);
      operationalDataLoaded = false;
      void loadOperationalData().then(() => router());
      router();
    }
    return;
  }

  if (target.id === 'toggle-add-user-password') { const input=document.getElementById('add-user-password') as HTMLInputElement|null; if(input){input.type=input.type==='password'?'text':'password'; target.textContent=input.type==='password'?'إظهار كلمة المرور':'إخفاء كلمة المرور';} return; }
  if (target.dataset.action === 'open-broker-reassign') {
    const modal = document.getElementById('broker-reassignment-modal');
    const form = document.getElementById('broker-assignment-form') as HTMLFormElement | null;
    const shipmentInput = form?.elements.namedItem('shipment_number') as HTMLInputElement | null;
    if (shipmentInput) shipmentInput.value = target.dataset.shipmentNumber || '';
    if (modal) modal.style.display = 'flex';
    void loadBrokerDirectory();
    return;
  }
  if (target.dataset.action === 'close-broker-reassign') {
    const modal = document.getElementById('broker-reassignment-modal'); if (modal) modal.style.display = 'none'; return;
  }

  if (target.dataset.action === 'print-finance-invoice') {
    const invoiceNumber=target.dataset.invoice; if(!invoiceNumber) return;
    try { const response=await api.get('/finance/invoices'); const invoice=(response.data||[]).find((x:any)=>String(x.invoice_number)===invoiceNumber); if(!invoice) throw new Error('الفاتورة غير موجودة'); const lines=(invoice.port_charge_lines||[]).map((x:any)=>`<tr><td>${escapeHtml(String(x.description||'رسوم ميناء'))}</td><td>${Number(x.amount||0).toFixed(2)}</td></tr>`).join(''); const popup=window.open('','_blank','width=800,height=650'); if(!popup) throw new Error('اسمحي بالنوافذ المنبثقة لطباعة الفاتورة'); popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>فاتورة الميناء</title><style>body{font-family:Arial;padding:32px}h2{text-align:center}table{width:100%;border-collapse:collapse;margin-top:24px}td,th{border:1px solid #777;padding:10px;text-align:right}.total{font-size:22px;font-weight:bold}</style><h2>فاتورة رسوم وخدمات الميناء</h2><p>رقم الفاتورة: ${escapeHtml(String(invoice.invoice_number))}<br>رقم الشحنة: ${escapeHtml(String(invoice.shipment_number))}<br>رقم المانيفست: ${escapeHtml(String(invoice.manifest_id||''))}<br>تاريخ الإصدار: ${escapeHtml(String(invoice.created_at||''))}</p><table><thead><tr><th>الخدمة</th><th>المبلغ</th></tr></thead><tbody>${lines}</tbody></table><p class="total">الإجمالي: ${Number(invoice.total_amount||0).toFixed(2)} ${escapeHtml(String(invoice.currency||''))}</p><p>هذه الفاتورة خاصة برسوم وخدمات الميناء فقط ولا تشمل الرسوم الجمركية.</p><script>window.onload=()=>window.print();</script></html>`); popup.document.close(); } catch(error:any){alert(error?.message||'تعذر طباعة الفاتورة.');}
    return;
  }

  // فتح نافذة إضافة مستخدم
if (target.id === 'add-user-btn') {
  const modal = document.getElementById('add-user-modal');

  if (modal) {
    modal.style.display = 'flex';
  }

  return;
}

// إغلاق نافذة إضافة المستخدم
if (target.dataset.action === 'close-user-modal') {
  const modal = document.getElementById('add-user-modal');
  if (modal) modal.style.display = 'none';
  return;
}

// إغلاق نافذة تعديل المستخدم
if (target.dataset.action === 'close-edit-modal') {
  const modal = document.getElementById('edit-user-modal');
  if (modal) modal.style.display = 'none';
  return;
}
// تعديل دور مستخدم من قاعدة البيانات
if (target.dataset.action === 'edit-backend-user') {
  const userId = Number(target.dataset.userId);
  const user = backendUsers.find(item => item.id === userId);
  if (!user) return;
  if (user.is_primary_admin) { alert('حساب الأدمن الأساسي محمي ولا يمكن تعديل بياناته.'); return; }
  const form = document.getElementById('edit-user-form') as HTMLFormElement | null;
  if (!form) return;
  (form.elements.namedItem('oldUsername') as HTMLInputElement).value = String(user.id);
  (form.elements.namedItem('username') as HTMLInputElement).value = user.username;
  (form.elements.namedItem('email') as HTMLInputElement).value = user.email;
  (form.elements.namedItem('role') as HTMLSelectElement).value = mapBackendRole(user.role) || 'customs-officer';
  (form.elements.namedItem('is_active') as HTMLSelectElement).value = String(user.is_active);
  const modal = document.getElementById('edit-user-modal');
  if (modal) modal.style.display = 'flex';
  return;
}

if (target.dataset.action === 'delete-backend-user') {
  const userId = Number(target.dataset.userId);
  const username = target.dataset.username || '';
  if (!userId || !username) return;
  if (backendUsers.find(u => u.id === userId)?.is_primary_admin) { alert('حساب الأدمن الأساسي محمي ولا يمكن حذفه.'); return; }
  if (getUser()?.username === username) { alert('لا يمكنك حذف حسابك أثناء استخدامه.'); return; }
  if (!confirm(`هل تريد حذف حساب ${username}؟`)) return;
  try {
    await api.delete(`/auth/users/${userId}`);
    logActivity('حذف مستخدم', `تم حذف حساب المستخدم ${username}`);
    await loadUsersFromBackend();
    alert('تم حذف المستخدم بنجاح.');
  } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر حذف المستخدم.'); }
  return;
}

// تفعيل وتعطيل مستخدم من قاعدة البيانات
if (target.dataset.action === 'retry-data-load') { operationalDataLoaded = false; await loadOperationalData(); router(); return; }

if (target.dataset.action === 'mark-notification-read') {
  const id = target.dataset.notificationId; if (!id) return;
  try { await api.patch(`/notifications/${id}/read`, {is_read:true}); await loadOperationalData(); router(); } catch (error:any) { alert(error?.response?.data?.detail || 'تعذر تحديث الرسالة'); }
  return;
}
if (target.dataset.action === 'edit-report-note') {
  const id = target.dataset.reportId; const report = backendReports.find(x => x.id === id); if (!id || !report) return;
  const note = window.prompt('أدخل الملاحظة اليدوية للتقرير:', report.note || '');
  if (note === null) return;
  try { await api.patch(`/reports/${id}/note`, {note, updated_by:getUser()?.username || 'unknown'}); await loadOperationalData(); router(); } catch (error:any) { alert(error?.response?.data?.detail || 'تعذر حفظ الملاحظة'); }
  return;
}
if (target.dataset.action === 'generate-auto-report') {
  const user = getUser();
  const title = `تقرير حالة النظام - ${new Date().toLocaleString('ar')}`;
  const summary = `عدد المنافيست: ${Manifests.length}\nعدد المعاينات: ${Inspections.length}\nعدد التصاريح: ${Permits.length}\nعدد تصاريح الخروج: ${ExitPermits.length}\nعدد الشحنات المفرج عنها: ${detailedShipments.filter((x:any) => Boolean(x.final_release_number)).length}`;
  try { await api.post('/reports/', {report_title:title, generated_by:user?.username || 'system', report_type:'SystemOperations', summary_data:summary, note:''}); await loadOperationalData(); router(); } catch (error:any) { alert(error?.response?.data?.detail || 'تعذر إنشاء التقرير الآلي'); }
  return;
}

if (target.dataset.action === 'toggle-backend-user') {
  const userId = Number(target.dataset.userId);
  const username = target.dataset.username;
  const isActive = target.dataset.isActive === 'true';

  if (!userId || !username) return;
  if (backendUsers.find(u => u.id === userId)?.is_primary_admin) { alert('حساب الأدمن الأساسي محمي ولا يمكن تعطيله أو تفعيله من هذه الشاشة.'); return; }

  const currentUser = getUser();

  if (currentUser?.username === username && isActive) {
    alert('لا يمكنك تعطيل حسابك أثناء استخدامه.');
    return;
  }

  const action = isActive ? 'تعطيل' : 'تفعيل';

  if (!confirm(`هل تريد ${action} حساب ${username}؟`)) return;

  const button = target as HTMLButtonElement;
  button.disabled = true;

  try {
    await api.patch(`/auth/users/${userId}/status`, {
      is_active: !isActive
    });

    await loadUsersFromBackend();
    alert(`تم ${action} الحساب بنجاح.`);
  } catch (error) {
    console.error(error);

    let message = 'تعذر تحديث حالة المستخدم.';

    if (axios.isAxiosError(error)) {
      message = error.response?.data?.detail ||
                error.response?.data?.message ||
                message;
    }

    alert(message);
    button.disabled = false;
  }

  return;
}

  if (target.dataset.action === 'toggle-shipment') {
    const current = Shipments[Number(target.dataset.index)];
    if (!current) return;
    try {
      await api.patch(`/cargo/${encodeURIComponent(current.id)}/status`, { status: current.status === 'قيد المراجعة' ? 'Cleared' : 'Pending' });
      await loadOperationalData(); router();
    } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر تحديث حالة الشحنة.'); }
    return;
  }

  if (target.dataset.action === 'toggle-inspection') {
    const current = Inspections[Number(target.dataset.index)];
    if (!current) return;
    const next = current.result === 'سليم' ? 'Failed' : 'Passed';
    if (next === 'Passed' && !current.certificateNumber) {
      alert('أضف رقم شهادة المسري قبل اعتماد نتيجة التفتيش.'); return;
    }
    try {
      await api.patch(`/inspections/${encodeURIComponent(current.id)}/status`, { status: next, notes: current.notes });
      logActivity('تحديث نتيجة التفتيش', `تم تحديث نتيجة التفتيش للمعاملة ${current.id}`);
      await loadOperationalData(); router();
    } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر تحديث نتيجة التفتيش.'); }
    return;
  }

  if (target.dataset.action === 'approve-manifest') {
    const manifestId = target.dataset.manifest;
    if (!manifestId || !confirm(`اعتماد المانيفست ${manifestId}؟`)) return;
    try {
      await api.patch(`/cargo/${encodeURIComponent(manifestId)}/status`, { status: 'Approved' });
      await loadOperationalData();
      logActivity('اعتماد مانيفست', `تم اعتماد المانيفست ${manifestId}`);
      alert('تم اعتماد المانيفست وحفظ الحالة.'); router();
    } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر اعتماد المانيفست.'); }
    return;
  }

  if (target.dataset.action === 'retry-data-load') { operationalDataLoaded = false; void loadOperationalData().then(() => router()); return; }
  if (target.dataset.action === 'permit-filter') { permitStatusFilter = (target.dataset.filter || 'all') as any; router(); return; }
  if (target.dataset.action === 'retry-permit-upload') { const permitId=target.dataset.permitId||''; const picker=document.createElement('input'); picker.type='file'; picker.accept='.pdf,.png,.jpg,.jpeg,.webp'; picker.onchange=async()=>{ const file=picker.files?.[0]; if(!file) return; if(file.size>10*1024*1024){alert('حجم ملف التصريح يجب ألا يتجاوز 10 ميجابايت.');return;} try{const body=new FormData();body.append('file',file);await api.post(`/customs/permits/${encodeURIComponent(permitId)}/attachment`,body,{headers:{'Content-Type':'multipart/form-data'}});await api.patch(`/customs/permits/${encodeURIComponent(permitId)}/status`,{status:'Approved'});await loadOperationalData();alert('تم رفع المستند واعتماد التصريح.');router();}catch(error:any){alert(error?.response?.data?.detail||'تعذر رفع مستند التصريح.');}}; picker.click(); return; }
  if (target.dataset.action === 'open-shipment-register') { operationalDataLoaded = false; await loadOperationalData(); window.history.pushState({}, '', '/shipment-register'); router(); return; }
  if (target.dataset.action === 'open-manifest-register') { window.history.pushState({}, '', '/manifest-register'); router(); return; }
  if (target.dataset.action === 'open-inspection-register') { window.history.pushState({}, '', '/inspection-register'); router(); return; }
  if (target.dataset.action === 'back-to-manifest') { window.history.pushState({}, '', '/manifest'); router(); return; }
  if (target.dataset.action === 'back-to-inspection') { window.history.pushState({}, '', '/inspection'); router(); return; }
  if (target.dataset.action === 'manifest-filter') { manifestStatusFilter=(target.dataset.filter||'all') as any; router(); return; }
  if (target.dataset.action === 'inspection-filter') { inspectionStatusFilter=(target.dataset.filter||'all') as any; router(); return; }
  if (target.dataset.action === 'open-assessment-register') { window.history.pushState({}, '', '/customs-assessment-register'); router(); return; }
  if (target.dataset.action === 'back-to-assessment') { window.history.pushState({}, '', '/customs-assessment'); router(); return; }
  if (target.dataset.action === 'assessment-filter') { assessmentStatusFilter=(target.dataset.filter||'all') as any; router(); return; }
  if (target.dataset.action === 'back-to-shipments') { window.history.pushState({}, '', '/shipment'); router(); return; }
if (target.dataset.action === 'refresh-voyages') {
  await loadOperationalData(); router(); return;
}

if (target.dataset.action === 'print-final-invoice') {
  const shipmentId = target.dataset.shipment || '';
  const shipment = detailedShipments.find((x:any) => String(x.shipment_number || x.id) === shipmentId);
  if (!shipment) { alert('الشحنة غير موجودة.'); return; }
  const manifestId = String(shipment.manifest_id || '');
  const manifest = Manifests.find(m => m.id === manifestId);
  if (!manifest) { alert('بيانات المانيفست المرتبط بالشحنة غير موجودة.'); return; }
  const duties = CustomsAssessments.filter(a => a.manifestId === manifestId && (a as any).shipmentId === shipmentId);
  const amountsByCurrency: Record<string, number> = {};
  const goodsCurrency = String(shipment.currency || 'SDG').toUpperCase();
  const portCurrency = goodsCurrency;
  amountsByCurrency[portCurrency] = (amountsByCurrency[portCurrency] || 0) + Number(shipment.port_fees_amount || 0);
  duties.forEach(a => { const currency = a.currency || 'غير محددة'; amountsByCurrency[currency] = (amountsByCurrency[currency] || 0) + Number(a.customsDuty || 0); });
  const totalsMarkup = Object.entries(amountsByCurrency).map(([currency,amount]) => `<p class="total">الإجمالي بعملة ${escapeHtml(currency)}: ${amount.toFixed(2)}</p>`).join('');
  const popup = window.open('', '_blank', 'width=900,height=700');
  if (!popup) { alert('يرجى السماح بالنوافذ المنبثقة لطباعة الفاتورة.'); return; }
  popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>الفاتورة النهائية ${escapeHtml(shipmentId)}</title><style>body{font-family:Arial,sans-serif;padding:32px;color:#111}h1,h2{text-align:center}table{width:100%;border-collapse:collapse;margin-top:24px}th,td{border:1px solid #777;padding:10px;text-align:right}.total{font-size:20px;font-weight:bold;margin-top:24px}.meta{line-height:2}</style></head><body><h1>فاتورة رسوم وخدمات الميناء</h1><h2>إدارة الميناء</h2><div class="meta">رقم الشحنة: ${escapeHtml(shipmentId)}<br>رقم المانيفست: ${escapeHtml(manifestId)}<br>السفينة: ${escapeHtml(manifest.vessel)}<br>رقم الرحلة: ${escapeHtml(manifest.voyage)}<br>ميناء الاستقبال: ${escapeHtml(manifest.receptionPort)}<br>تاريخ الإصدار: ${new Date().toLocaleString('ar')}</div><table><thead><tr><th>نوع الرسوم</th><th>التفاصيل</th><th>المبلغ</th></tr></thead><tbody><tr><td>رسوم الميناء</td><td>إجمالي رسوم الميناء المسجلة للشحنة</td><td>${Number(shipment.port_fees_amount || 0).toFixed(2)} ${escapeHtml(portCurrency)} (${shipment.port_fees_paid ? 'مدفوع' : 'مستحق'})</td></tr></tbody></table>${totalsMarkup}<p>هذه الفاتورة خاصة برسوم وخدمات الميناء فقط، ولا تشمل الرسوم الجمركية.</p><script>window.onload=()=>window.print();</script></body></html>`);
  popup.document.close(); return;
}

if (target.dataset.action === 'print-finance-receipt') {
  const id=target.dataset.paymentId; if(!id) return;
  try { const response=await api.get('/finance/payments'); const row=(response.data||[]).find((x:any)=>String(x.id)===id); if(!row) throw new Error('الإيصال غير موجود'); const popup=window.open('','_blank','width=700,height=600'); if(!popup) throw new Error('اسمحي بالنوافذ المنبثقة لطباعة الإيصال'); popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>إيصال رسوم الميناء</title><style>body{font-family:Arial;padding:32px}h2{text-align:center}p{font-size:18px;line-height:2}</style><h2>إيصال تحصيل رسوم وخدمات الميناء</h2><p>رقم الإيصال: ${escapeHtml(String(row.receipt_number||''))}<br>رقم الفاتورة: ${escapeHtml(String(row.invoice_number||''))}<br>رقم الشحنة: ${escapeHtml(String(row.shipment_number||''))}<br>المبلغ المستلم: ${Number(row.amount||0).toFixed(2)} ${escapeHtml(String(row.currency||''))}<br>طريقة الدفع: ${row.method==='Electronic'?'إلكتروني':'نقدي'}<br>الموظف: ${escapeHtml(String(row.recorded_by||''))}<br>التاريخ: ${escapeHtml(String(row.created_at||''))}</p><script>window.onload=()=>window.print();</script></html>`); popup.document.close(); } catch(error:any){alert(error?.message||'تعذر طباعة الإيصال.');}
  return;
}

if (target.dataset.action === 'print-customs-receipt') {
  const id=target.dataset.paymentId; if(!id) return;
  try { const response=await api.get('/customs-finance/payments'); const row=(response.data||[]).find((x:any)=>String(x.id)===id); if(!row) throw new Error('الإيصال غير موجود'); const popup=window.open('','_blank','width=700,height=600'); if(!popup) throw new Error('اسمحي بالنوافذ المنبثقة لطباعة الإيصال'); popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>إيصال جمركي</title><style>body{font-family:Arial;padding:32px}h2{text-align:center}p{font-size:18px;line-height:2}</style><h2>إيصال تحصيل رسوم جمركية</h2><p>رقم الإيصال: ${escapeHtml(String(row.receipt_number||''))}<br>رقم الفاتورة: ${escapeHtml(String(row.invoice_number||''))}<br>رقم الشحنة: ${escapeHtml(String(row.shipment_number||''))}<br>المبلغ المستلم: ${Number(row.amount||0).toFixed(2)} ${escapeHtml(String(row.currency||''))}<br>طريقة الدفع: نقدي<br>الموظف: ${escapeHtml(String(row.recorded_by||''))}<br>التاريخ: ${escapeHtml(String(row.created_at||''))}</p><script>window.onload=()=>window.print();</script></html>`); popup.document.close(); } catch(error:any){alert(error?.message||'تعذر طباعة الإيصال.');}
  return;
}

if (target.dataset.action === 'customs-final-release') {
  const shipmentNumber=target.dataset.shipment; if(!shipmentNumber) return;
  if(!confirm(`تأكيد إصدار الإفراج الجمركي النهائي للشحنة ${shipmentNumber} بعد التحقق من السداد؟`)) return;
  try { const response=await api.post(`/customs/shipments/${encodeURIComponent(shipmentNumber)}/final-release`,{}); await loadOperationalData(); alert(`تم إصدار الإفراج الجمركي النهائي. رقم الإفراج: ${response.data?.data?.final_release_number||''} وتم إشعار إدارة الميناء.`); router(); }
  catch(error:any){alert(error?.response?.data?.detail||'تعذر إصدار الإفراج الجمركي النهائي.');}
  return;
}
if (target.dataset.action === 'issue-port-invoice') {
  const shipmentNumber=target.dataset.shipment; if(!shipmentNumber) return;
  try { const response=await api.post('/finance/invoices',{shipment_number:shipmentNumber}); alert(`تم إصدار فاتورة الميناء وإرسالها للحسابات: ${response.data?.data?.invoice_number||''}`); await loadOperationalData(); router(); }
  catch(error:any){alert(error?.response?.data?.detail||'تعذر إصدار فاتورة الميناء.');}
  return;
}
if (target.dataset.action === 'complete-gate-out') {
  const shipmentNumber=target.dataset.shipment; const permitNumber=target.dataset.permit; if(!shipmentNumber||!permitNumber) return;
  if(!confirm(`تأكيد تسجيل خروج الشحنة ${shipmentNumber} من بوابة الميناء؟`)) return;
  try { await api.post(`/shipments/${encodeURIComponent(shipmentNumber)}/gate-out`,{permit_number:permitNumber,released_by:getUser()?.username||'unknown'}); await loadOperationalData(); alert('تم تسجيل خروج الشحنة من الميناء.'); router(); }
  catch(error:any){alert(error?.response?.data?.detail||'تعذر تسجيل خروج الشحنة.');}
  return;
}

if (target.dataset.action === 'pay-port-fees') {
  const shipmentId = target.dataset.shipment || '';
  const current = detailedShipments.find((x:any) => String(x.shipment_number || x.id) === shipmentId);
  if (!current) return;
  const modal = document.getElementById('fees-modal');
  const currencyInput = document.querySelector<HTMLInputElement>('#fees-modal input[name=currency]'); if (currencyInput) currencyInput.value = 'SDG';
  const label = document.getElementById('fees-manifest-number');
  if (label) label.textContent = `رقم الشحنة: ${shipmentId} — المانيفست: ${current.manifest_id}`;
  if (modal) {
    modal.dataset.shipment = shipmentId;
    modal.style.display = 'flex';
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('#fees-form input[name="rate_0"]')?.focus());
  }
  return;
}

if (target.dataset.action === 'close-fees') {
  const modal = document.getElementById('fees-modal');

  if (modal) modal.style.display = 'none';

  return;
}

if (target.dataset.action === 'receive-deposit') {
  const id = target.dataset.depositId; const raw = prompt('أدخل المبلغ المستلم فعلياً:'); const amount = Number(raw);
  if (!id || !Number.isFinite(amount) || amount <= 0) return;
  try { await api.patch(`/finance/deposits/${encodeURIComponent(id)}/receive?amount=${encodeURIComponent(String(amount))}`, {}); await loadFinancePageData(); alert('تم تسجيل استلام مبلغ الأمانة.'); }
  catch (error:any) { alert(error?.response?.data?.detail || 'تعذر تسجيل الاستلام.'); }
  return;
}
if (target.dataset.action === 'settle-deposit') {
  const id = target.dataset.depositId; const amount = Number(prompt('أدخل المبلغ المراد رده أو خصمه:'));
  if (!id || !Number.isFinite(amount) || amount <= 0) return;
  const action = confirm('اختر موافق للرد لصاحب الشحنة، أو إلغاء للخصم من الأمانة.') ? 'Refund' : 'Deduct';
  const reason = prompt('اكتب سبب التسوية:'); if (!reason) return;
  const approval_reference = action === 'Deduct' ? prompt('أدخل رقم اعتماد الجهة المخولة للخصم:') : null;
  if (action === 'Deduct' && !approval_reference) return;
  try { await api.patch(`/finance/deposits/${encodeURIComponent(id)}/settlement`, {action, amount, reason, approval_reference}); await loadFinancePageData(); alert('تم تسجيل تسوية الأمانة.'); }
  catch (error:any) { alert(error?.response?.data?.detail || 'تعذر تسوية الأمانة.'); }
  return;
}

if (target.dataset.action === 'verify-finance-payment') {
  const paymentId = target.dataset.paymentId;
  if (!paymentId || !confirm('هل تم التحقق فعلياً من وصول المبلغ إلى الحساب؟')) return;
  try { await api.patch(`/finance/payments/${encodeURIComponent(paymentId)}/verify`, {}); await loadFinancePageData(); alert('تم تأكيد الدفع وتحديث رصيد الفاتورة.'); }
  catch (error:any) { alert(error?.response?.data?.detail || 'تعذر تأكيد الدفع.'); }
  return;
}

// إصدار إذن الخروج من خدمة الجمارك وقاعدة البيانات
if (target.dataset.action === 'issue-exit-permit') {
  const shipmentNumber = target.dataset.shipment;
  const manifestId = target.dataset.manifest;
  if (!shipmentNumber || !manifestId) return;
  // Refresh the operational lists, then verify the certificate directly from the
  // inspection service. Do not rely on a possibly stale or differently-normalized
  // frontend cache when matching shipment_number/cargo_id.
  await loadOperationalData();
  const current = Manifests.find(item => String(item.id).trim() === String(manifestId).trim());
  if (!current || !['معتمد','إفراج جزئي','تم الإفراج النهائي'].includes(current.status)) { alert('يجب اعتماد المانيفست وصدور الإفراج الجمركي للشحنة أولاً.'); return; }
  let certifiedInspection = false;
  try {
    const inspectionResponse = await api.get<any[]>('/inspections/');
    const rows = Array.isArray(inspectionResponse.data) ? inspectionResponse.data : [];
    certifiedInspection = rows.some((record:any) => {
      const recordShipment = [record.shipment_number, record.cargo_id, record.shipment_id]
        .some(value => value != null && String(value).trim() === String(shipmentNumber).trim());
      const recordManifest = String(record.manifest_id || '').trim();
      const passed = ['Passed', 'سليم'].includes(String(record.status || '').trim());
      const certificate = String(record.certificate_number || record.certificateNumber || '').trim();
      return recordShipment && passed && Boolean(certificate) && (!recordManifest || recordManifest === String(manifestId).trim());
    });
  } catch (error) {
    console.error('Could not refresh inspection certificates before exit permit issuance', error);
    alert('تعذر الاتصال بسجل المعاينات للتحقق من الشهادة. حاولي مرة أخرى.'); return;
  }
  if (!certifiedInspection) {
    alert(`لم يتم العثور على شهادة معاينة معتمدة للشحنة ${shipmentNumber} والمانيفست ${manifestId}. تأكدي من أن نتيجة المعاينة «سليم» وأن رقم الشهادة محفوظ.`); return;
  }
  if (!CustomsAssessments.some(item => item.shipmentId === shipmentNumber && item.status === 'تم التقييم')) { alert('يجب إكمال التقييم الجمركي لهذه الشحنة أولاً.'); return; }
  const relatedPermits = Permits.filter(item => item.shipmentId === shipmentNumber && item.status !== 'مرفوض');
  if (relatedPermits.some(item => item.status !== 'تمت الموافقة')) { alert('يجب استكمال تصاريح هذه الشحنة والحصول على الموافقات أولاً.'); return; }
  if (ExitPermits.some(item => item.shipmentId === shipmentNumber)) { alert('تم إصدار إذن الخروج لهذه الشحنة مسبقاً.'); return; }
  try {
    const response = await api.post('/customs/exit-permits', { shipment_number: shipmentNumber });
    await loadOperationalData();
    logActivity('إصدار إذن خروج', `تم إصدار إذن خروج للشحنة ${shipmentNumber}`);
    alert(`تم إصدار إذن الخروج وحفظه.\nرقم الإذن: ${response.data?.permit_number || 'راجع سجل الأذونات'}`);
    router();
  } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر إصدار إذن الخروج.'); }
  return;
}

// تم نقل الإفراج الجمركي النهائي إلى شؤون الجمارك؛ الميناء يصدر إذن الخروج ويسجل خروج البوابة.
});

window.addEventListener('popstate', () => {
  if (getUser()) {
    operationalDataLoaded = false;
    void loadOperationalData().then(() => router());
  } else {
    router();
  }
});

function formatApiError(error: any): string {
  const detail = error?.response?.data?.detail ?? error?.response?.data?.message ?? error?.message;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) return detail.map((item:any) => { const loc = Array.isArray(item?.loc) ? item.loc.join(' → ') : ''; return [loc, item?.msg || item?.message].filter(Boolean).join(': '); }).filter(Boolean).join('\n') || 'تحققي من البيانات المدخلة.';
  if (detail && typeof detail === 'object') return Object.entries(detail).map(([k,v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
  return 'حدث خطأ غير متوقع. راجعي البيانات أو سجلات الخادم.';
}

// إضافة مستخدم جديد إلى قاعدة البيانات
 document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(cv && gv){cv.value=String(selected?.goods_value ?? '');} }
  if (target.id === 'valuation-mode') { const mode=(target as HTMLSelectElement).value; const wrap=document.getElementById('valuation-reason-wrap'); const reason=document.getElementById('valuation-reason') as HTMLTextAreaElement|null; const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(wrap)wrap.style.display=mode==='adjusted'?'':'none'; if(reason)reason.required=mode==='adjusted'; if(mode==='declared' && cv && gv)cv.value=gv.value; }
  if (target.id === 'permit-form' || target.name === 'shipmentId') { const selected = detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===((target as HTMLSelectElement).value)); const goods = document.getElementById('permit-goods-description') as HTMLInputElement|null; if(goods) goods.value = selected?.goods_type || selected?.goods_description || ''; }
  if (target.id === 'finance-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const currency=document.getElementById('finance-invoice-currency') as HTMLInputElement|null; if(currency) currency.value=selected?.currency==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const goodsValueField=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); const customsValueField=document.getElementById('customs-value-input') as HTMLInputElement|null; if(goodsValueField) goodsValueField.value=String(selected?.goods_value ?? ''); if(customsValueField && (document.getElementById('valuation-mode') as HTMLSelectElement|null)?.value!=='adjusted') customsValueField.value=String(selected?.goods_value ?? ''); const currency=document.getElementById('assessment-currency') as HTMLInputElement|null; const currencyCode=document.getElementById('assessment-currency-code') as HTMLInputElement|null; const code=String(selected?.currency||'SDG').toUpperCase(); if(currency) currency.value=code==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; if(currencyCode) currencyCode.value=code; }
  if (target.id === 'inspection-shipment-select') {
    const select = target as HTMLSelectElement;
    const manifestField = document.getElementById('inspection-manifest-field') as HTMLInputElement | null;
    const selected = select.selectedOptions[0];
    if (manifestField) manifestField.value = selected?.dataset.manifest || '';
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement;
  if (form.id !== 'add-user-form') return;
  event.preventDefault();
  const data = new FormData(form);
  const username = String(data.get('username') || '').trim().toLowerCase();
  const email = String(data.get('email') || '').trim().toLowerCase();
  const password = String(data.get('password') || '');
  const role = String(data.get('role') || '') as Role;
  const departmentByRole: Record<Role,string> = { admin:'إدارة النظام', 'customs-officer':'إدارة الجمارك', inspector:'إدارة التفتيش', port:'إدارة الميناء', accountant:'إدارة الحسابات' };
  const department = departmentByRole[role] || 'غير محدد';
  const roleMap: Record<Role, string> = { admin: 'Admin', 'customs-officer': 'CustomsOfficer', inspector: 'Inspector', port: 'Port', accountant: 'Accountant' };
  if (!username || !email || !password || !role) { alert('يرجى تعبئة جميع الحقول.'); return; }
  try {
    await api.post('/auth/users', { username, email, password, role: roleMap[role], department });
    logActivity('إضافة مستخدم', `تم إنشاء حساب جديد للمستخدم ${username}`);
    form.reset();
    const modal = document.getElementById('add-user-modal'); if (modal) modal.style.display = 'none';
    await loadUsersFromBackend();
    alert('تمت إضافة المستخدم بنجاح.');
  } catch (error: any) { alert(`تعذر إضافة المستخدم:\n${formatApiError(error)}`); }
});

// تحديث جميع بيانات المستخدم في قاعدة البيانات
 document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(cv && gv){cv.value=String(selected?.goods_value ?? '');} }
  if (target.id === 'valuation-mode') { const mode=(target as HTMLSelectElement).value; const wrap=document.getElementById('valuation-reason-wrap'); const reason=document.getElementById('valuation-reason') as HTMLTextAreaElement|null; const cv=document.getElementById('customs-value-input') as HTMLInputElement|null; const gv=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); if(wrap)wrap.style.display=mode==='adjusted'?'':'none'; if(reason)reason.required=mode==='adjusted'; if(mode==='declared' && cv && gv)cv.value=gv.value; }
  if (target.id === 'permit-form' || target.name === 'shipmentId') { const selected = detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===((target as HTMLSelectElement).value)); const goods = document.getElementById('permit-goods-description') as HTMLInputElement|null; if(goods) goods.value = selected?.goods_type || selected?.goods_description || ''; }
  if (target.id === 'finance-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const currency=document.getElementById('finance-invoice-currency') as HTMLInputElement|null; if(currency) currency.value=selected?.currency==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; }
  if (target.id === 'customs-shipment-select') { const selected=detailedShipments.find((x:any)=>String(x.shipment_number||x.id)===(target as HTMLSelectElement).value); const goodsValueField=document.querySelector<HTMLInputElement>('#assessment-form input[name="goodsValue"]'); const customsValueField=document.getElementById('customs-value-input') as HTMLInputElement|null; if(goodsValueField) goodsValueField.value=String(selected?.goods_value ?? ''); if(customsValueField && (document.getElementById('valuation-mode') as HTMLSelectElement|null)?.value!=='adjusted') customsValueField.value=String(selected?.goods_value ?? ''); const currency=document.getElementById('assessment-currency') as HTMLInputElement|null; const currencyCode=document.getElementById('assessment-currency-code') as HTMLInputElement|null; const code=String(selected?.currency||'SDG').toUpperCase(); if(currency) currency.value=code==='USD'?'دولار أمريكي (USD)':'جنيه سوداني (SDG)'; if(currencyCode) currencyCode.value=code; }
  if (target.id === 'inspection-shipment-select') {
    const select = target as HTMLSelectElement;
    const manifestField = document.getElementById('inspection-manifest-field') as HTMLInputElement | null;
    const selected = select.selectedOptions[0];
    if (manifestField) manifestField.value = selected?.dataset.manifest || '';
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement;
  if (form.id !== 'edit-user-form') return;
  event.preventDefault();
  const data = new FormData(form);
  const userId = Number(data.get('oldUsername'));
  const role = String(data.get('role') || '') as Role;
  const username = String(data.get('username') || '').trim().toLowerCase();
  const email = String(data.get('email') || '').trim().toLowerCase();
  const is_active = String(data.get('is_active')) === 'true';
  const roleMap: Record<Role, string> = { admin: 'Admin', 'customs-officer': 'CustomsOfficer', inspector: 'Inspector', port: 'Port', accountant: 'Accountant' };
  const targetUser = backendUsers.find(user => user.id === userId);
  if (!userId || !role || !targetUser || !username || !email) { alert('يرجى التأكد من تعبئة جميع الحقول المطلوبة.'); return; }
  if (getUser()?.username === targetUser.username && username !== targetUser.username) { alert('لا يمكنك تغيير اسم المستخدم للحساب الذي تستخدمه حالياً.'); return; }
  try {
    await api.patch(`/auth/users/${userId}`, { username, email, role: roleMap[role], is_active });
    logActivity('تعديل بيانات مستخدم', `تم تحديث بيانات المستخدم ${username}`);
    const modal = document.getElementById('edit-user-modal'); if (modal) modal.style.display = 'none';
    form.reset(); await loadUsersFromBackend(); alert('تم تحديث بيانات المستخدم بنجاح.');
  } catch (error: any) { alert(error?.response?.data?.detail || 'تعذر تحديث بيانات المستخدم.'); }
});

// البحث والتصفية في إدارة المستخدمين
function filterUsers(): void {
  const searchInput = document.getElementById('user-search') as HTMLInputElement | null;
  const roleFilter = document.getElementById('user-role-filter') as HTMLSelectElement | null;
  const statusFilter = document.getElementById('user-status-filter') as HTMLSelectElement | null;
  if (!searchInput || !roleFilter || !statusFilter) return;
  const search = searchInput.value.trim().toLowerCase();
  const selectedRole = roleFilter.value;
  const selectedStatus = statusFilter.value;
  const filtered = backendUsers.filter(user => {
    const role = mapBackendRole(user.role);
    return !!role && (user.username.toLowerCase().includes(search) || user.email.toLowerCase().includes(search)) &&
      (!selectedRole || role === selectedRole) && (!selectedStatus || (selectedStatus === 'active' && user.is_active) || (selectedStatus === 'inactive' && !user.is_active));
  });
  renderBackendUsers(filtered);
}
// تشغيل البحث والتصفية

function updatePortFeeEstimate(): void { /* Amounts are calculated exclusively by the backend. */ }
document.addEventListener('change',(event)=>{if((event.target as HTMLElement).closest?.('#fees-form')) updatePortFeeEstimate();});

document.addEventListener('input', (event) => {
  const target = event.target as HTMLElement & { name?: string };

  if (target.id === 'user-search') {
    filterUsers();
  }
});

document.addEventListener('change', (event) => {
  const target = event.target as HTMLElement & { name?: string };

  if (
    target.id === 'user-role-filter' ||
    target.id === 'user-status-filter'
  ) {
    filterUsers();
  }
});
// تشغيل النظام واستعادة الجلسة المحفوظة عند فتح الصفحة
router();
// Pick up records saved by other departments, redrawing only when something really changed.
function dataSignature(): string {
  return JSON.stringify([Manifests, Inspections, Permits, CustomsAssessments, ExitPermits, detailedShipments,
    backendNotifications, backendReports, backendActivityLogs, [...((window as any).__customsPaidShipments || [])]]);
}

// The user is typing: only add the new records to the drop-down lists, keeping every entered value.
function refreshSelectOptions(user: SessionUser): void {
  const content = document.getElementById('app-content');
  if (!content) return;
  const fresh = document.createElement('template');
  fresh.innerHTML = buildPageHtml(window.location.pathname, user);
  content.querySelectorAll<HTMLSelectElement>('form[id] select[name]').forEach(select => {
    if (['shipment-broker-select', 'notification-recipient-target', 'broker-reassign-select'].includes(select.id)) return;
    const next = fresh.content.querySelector<HTMLSelectElement>(`#${select.closest('form')!.id} select[name="${select.name}"]`);
    if (!next || next.innerHTML === select.innerHTML) return;
    const chosen = select.value;
    select.innerHTML = next.innerHTML;
    if (Array.from(select.options).some(option => option.value === chosen)) select.value = chosen;
  });
}

// Redraw without closing the opened archive files or moving the page.
function rerenderKeepingView(): void {
  const content = document.getElementById('app-content');
  const opened = Array.from(content?.querySelectorAll('details.archive-shipment[open] summary strong') || []).map(x => x.textContent);
  const search = document.getElementById('shipment-archive-search') as HTMLInputElement | null;
  const query = search?.value || '';
  const searching = Boolean(search) && document.activeElement === search;
  const pageTop = window.scrollY, contentTop = content?.scrollTop || 0;
  router();
  content?.querySelectorAll<HTMLDetailsElement>('details.archive-shipment').forEach(item => {
    if (opened.includes(item.querySelector('summary strong')?.textContent || '')) item.open = true;
  });
  const nextSearch = document.getElementById('shipment-archive-search') as HTMLInputElement | null;
  if (nextSearch && query) { nextSearch.value = query; nextSearch.dispatchEvent(new Event('input', { bubbles: true })); }
  if (nextSearch && searching) requestAnimationFrame(() => nextSearch.focus({ preventScroll: true }));
  window.scrollTo(0, pageTop); if (content) content.scrollTop = contentTop;
}

window.setInterval(() => {
  if (!getUser() || operationalDataLoading || document.hidden) return;
  void loadOperationalData().then(() => {
    const user = getUser();
    if (!user) return;
    updateNotificationBadge();
    const path = window.location.pathname;
    if (path === '/users' || path === '/profile') return; // these pages load their own data
    if (Array.from(document.querySelectorAll<HTMLElement>('.modal-overlay')).some(el => getComputedStyle(el).display !== 'none')) return;
    // Accounts tables are filled from their own endpoints; update them in place.
    if (path === '/accounts' || path === '/customs-accounts') {
      if (formDirty || document.activeElement?.tagName === 'SELECT') return;
      void (path === '/accounts' ? loadFinancePageData() : loadCustomsAccountsData());
      if (path === '/accounts') return;
    }
    if (dataSignature() === renderedDataSignature) return;
    if (formDirty) refreshSelectOptions(user);
    else if (path !== '/customs-accounts') rerenderKeepingView();
  });
}, 8000);

// JWT renewal is handled only by startInactivityMonitor to avoid concurrent refresh requests.

// Phone screens: the side menu is folded behind a button and closes after choosing a page.
document.addEventListener('click', event => {
  const element = event.target as HTMLElement;
  const sidebar = document.querySelector('.sidebar');
  const button = document.getElementById('mobile-menu-btn');
  if (element.closest('#mobile-menu-btn')) button?.setAttribute('aria-expanded', String(sidebar?.classList.toggle('menu-open')));
  else if (element.closest('.sidebar a[data-link]')) { sidebar?.classList.remove('menu-open'); button?.setAttribute('aria-expanded', 'false'); window.scrollTo(0, 0); }
});

// Signing in or out in another tab: reload so this tab never shows the previous account's screens.
window.addEventListener('storage', event => {
  if (event.key === 'auth_user' && event.oldValue !== event.newValue) window.location.reload();
});
