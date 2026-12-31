'use client';
import { useEffect, useState, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  Building2, Coins, Hash, ShieldCheck, KeyRound, Mail, MailCheck, Upload, History, Settings as SettingsIcon,
  DatabaseBackup, Download, RotateCcw, PlayCircle, CheckCircle2, XCircle, HardDrive, FileSpreadsheet, UsersRound, Trash2,
  UploadCloud, FileArchive, X, Loader2, ScanBarcode,
} from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { api, errMsg, fmtDateTime, downloadFile } from '../../../lib/api';
import { getClaims } from '../../../lib/auth';
import { DESKTOP } from '../../../lib/offline-session';
import { extractSerial } from '../../../lib/serial';
import { shrinkImage } from '../../../lib/shrink-image';
import AccountSettings from '../../../components/account-settings';
import BarcodeScanner from '../../../components/barcode-scanner';
import { clearCache, invalidateCache, refreshAllCaches } from '../../../lib/cache';
import Field from '../../../components/form-field';
import DataTable from '../../../components/data-table';
import ConfirmDialog from '../../../components/confirm-dialog';
import { CSV_BACKUP_ENABLED_KEY, csvBackupEnabled, csvFilename } from '../../../components/daily-csv-backup';
import { PasswordInput } from '../../../components/ui/password-input';
import UsersManager from '../../../components/users-manager';
import DesktopUpdates, { desktopUpdates } from '../../../components/desktop-updates';
import DesktopFreshCopy from '../../../components/desktop-fresh-copy';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Badge } from '../../../components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../../components/ui/card';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import LoadError from '../../../components/load-error';
import { Skeleton } from '../../../components/ui/skeleton';

/** Mirrors the backend's `applySerialFormat` so the admin sees the effect live. */
function previewSerialFormat(raw: string, rule: any): string {
  let value = raw;
  if (rule.removePrefix && value.startsWith(rule.removePrefix)) value = value.slice(rule.removePrefix.length);
  if (rule.removeSuffix && value.endsWith(rule.removeSuffix)) value = value.slice(0, value.length - rule.removeSuffix.length);
  if (rule.stripChars) {
    const drop = new Set(rule.stripChars as string);
    value = Array.from(value).filter((c) => !drop.has(c)).join('');
  }
  const keepLastN = Number(rule.keepLastN);
  if (keepLastN > 0 && value.length > keepLastN) value = value.slice(-keepLastN);
  if (rule.case === 'UPPER') value = value.toUpperCase();
  else if (rule.case === 'LOWER') value = value.toLowerCase();
  return value;
}

export default function SettingsPage() {
  const t = useTranslations();
  // Only the desktop app has the bridge; known after mounting, so the website renders the same as before.
  const [isDesktopApp, setIsDesktopApp] = useState(false);
  useEffect(() => setIsDesktopApp(Boolean(desktopUpdates())), []);
  const [company, setCompany] = useState<any>({});
  const [finance, setFinance] = useState<any>({});
  const [sequences, setSequences] = useState<any[]>([]);
  const [serialFormat, setSerialFormat] = useState<any>({});
  const [testScanOpen, setTestScanOpen] = useState(false);
  const [scanResult, setScanResult] = useState<{ raw: string; format?: string; extracted: string } | null>(null);
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirmPassword: '', busy: false });
  const [backup, setBackup] = useState<any>(null);
  const [schedule, setSchedule] = useState<any>({ enabled: true, dayOfWeek: null, hour: 18, minute: 0 });
  const [backupBusy, setBackupBusy] = useState(false);
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvDaily, setCsvDaily] = useState(true);
  const [restoreLocalOpen, setRestoreLocalOpen] = useState(false);
  const [restoreUploadOpen, setRestoreUploadOpen] = useState(false);
  const [restoreUndoOpen, setRestoreUndoOpen] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);
  /*
   * Presentation only — /users is independently restricted server-side.
   *
   * Managing staff belongs to the Tenant Admin now, not the platform owner: a
   * store hiring a cashier should not have to ask the platform for an account.
   */
  const [canManageUsers, setCanManageUsers] = useState(false);
  useEffect(() => {
    getClaims().then((claims) => setCanManageUsers(claims?.role === 'tenant_admin'));
  }, []);

  /*
   * The forms stay hidden until the saved values have arrived. Shown blank
   * after a failed load, one press of Save would replace the real settings.
   */
  const [settingsReady, setSettingsReady] = useState(false);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [sequencesReady, setSequencesReady] = useState(false);
  const [sequencesError, setSequencesError] = useState<unknown>(null);
  const [backupError, setBackupError] = useState<unknown>(null);

  const load = () => {
    setSettingsError(null);
    setSequencesError(null);
    api
      .get('/settings')
      .then((r) => {
        setCompany(r.data.company ?? {});
        setFinance(r.data.finance ?? {});
        setSerialFormat(r.data.serialFormat ?? {});
        setSettingsReady(true);
      })
      .catch(setSettingsError);
    api
      .get('/settings/sequences')
      .then((r) => {
        setSequences(r.data);
        setSequencesReady(true);
      })
      .catch(setSequencesError);
  };
  useEffect(load, []);

  const loadBackup = () => {
    setBackupError(null);
    api
      .get('/backup/status')
      .then((r) => {
        setBackup(r.data);
        setSchedule(r.data.schedule);
      })
      .catch(setBackupError);
  };
  useEffect(loadBackup, []);

  // localStorage is only readable after mount, so the toggle syncs here.
  useEffect(() => setCsvDaily(csvBackupEnabled()), []);

  const runBackupNow = async () => {
    setBackupBusy(true);
    try {
      await api.post('/backup/run');
      toast.success(t('settings.backupDone'));
      loadBackup();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBackupBusy(false);
    }
  };

  const saveSchedule = async () => {
    try {
      await api.put('/backup/schedule', schedule);
      toast.success(t('common.saved'));
      loadBackup();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const doDownload = async () => {
    try {
      const storeName = (company.name?.trim() || 'Store').trim().replace(/[\s/\\?%*:|"<>]+/g, '-').replace(/-+/g, '-');
      const dateStr = new Date().toISOString().slice(0, 10);
      await downloadFile('/backup/download', `${storeName}-backup-${dateStr}.json.gz`);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const doCsvExport = async () => {
    setCsvBusy(true);
    try {
      const storeName = (company.name?.trim() || 'Store').trim().replace(/[\s/\\?%*:|"<>]+/g, '-').replace(/-+/g, '-');
      const dateStr = new Date().toISOString().slice(0, 10);
      await downloadFile('/backup/csv', `${storeName}-backup-${dateStr}.zip`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setCsvBusy(false);
    }
  };

  const runRestore = async (send: () => Promise<{ data: any }>) => {
    setBackupBusy(true);
    try {
      const { data } = await send();
      clearCache();
      refreshAllCaches();
      try {
        for (let i = window.localStorage.length - 1; i >= 0; i--) {
          const k = window.localStorage.key(i);
          if (k && (k.startsWith('sms:') || k.startsWith('solar:') || k.includes('cache'))) {
            window.localStorage.removeItem(k);
          }
        }
      } catch {}
      toast.success(t('settings.restoreDone', { rows: data.rowCount }));
      if (data.skippedRows) toast.warning(t('settings.restoreSkipped', { rows: data.skippedRows }), { duration: 10000 });
      setRestoreFile(null);
      loadBackup();
      setTimeout(() => {
        window.location.href = '/dashboard';
      }, data.skippedRows ? 6000 : 800);
    } catch (e) {
      toast.error(errMsg(e));
      throw e;
    } finally {
      setBackupBusy(false);
    }
  };

  const doRestoreLocal = () => runRestore(() => api.post('/backup/restore/local'));

  const doRestoreUndo = () => runRestore(() => api.post('/backup/restore/undo'));

  const doRestoreUpload = async () => {
    if (!restoreFile) return;
    // The website takes at most 4.5 MB in one request; the desktop app has no such limit.
    if (!DESKTOP && restoreFile.size > 4 * 1024 * 1024) {
      toast.error(t('settings.restoreTooLarge'), { duration: 10000 });
      return;
    }
    const fd = new FormData();
    fd.append('file', restoreFile);
    await runRestore(() => api.post('/backup/restore/upload', fd));
  };

  const uploadLogo = async (file: File) => {
    setIsUploadingLogo(true);
    try {
      const fd = new FormData();
      fd.append('file', await shrinkImage(file, 800));
      fd.append('entity', 'Company');
      fd.append('entityId', 'company');
      const { data } = await api.post('/uploads', fd);
      setCompany((c: any) => ({ ...c, logoUrl: data.path }));
      toast.success(t('settings.logoUploaded'));
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setIsUploadingLogo(false);
      if (logoInputRef.current) logoInputRef.current.value = '';
    }
  };

  const saveSetting = async (key: string, value: any) => {
    try {
      await api.put(`/settings/${key}`, value);
      // Branding and company details are read from cache on every page load.
      invalidateCache('settings');
      toast.success(t('common.saved'));
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const saveSequence = async (seq: any) => {
    try {
      await api.patch(`/settings/sequences/${seq.id}`, {
        prefix: seq.prefix,
        nextNumber: Number(seq.nextNumber),
        padding: Number(seq.padding),
      });
      toast.success(t('common.saved'));
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const pwMismatch = pw.confirmPassword.length > 0 && pw.newPassword !== pw.confirmPassword;
  const canChangePassword =
    !!pw.currentPassword && pw.newPassword.length >= 8 && pw.newPassword === pw.confirmPassword;

  // Changed directly against the current password — no emailed code, so this
  // works with no SMTP configured. Changing the email still uses a code, since
  // there the point is proving control of the mailbox.



  const CodeBanner = () => (
    <div className="flex items-start gap-2 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
      <MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
      <span>{t('auth.codeHint')}</span>
    </div>
  );

  const settingsPending = settingsError ? <LoadError error={settingsError} onRetry={load} /> : <Skeleton className="h-64" />;
  const sequencesPending = sequencesError ? <LoadError error={sequencesError} onRetry={load} /> : <Skeleton className="h-64" />;
  const backupReady = backup !== null && !backupError;

  return (
    <div className="space-y-6">
      <PageHeader icon={SettingsIcon} title={t('settings.title')} subtitle={t('settings.subtitle')} />

      <Tabs defaultValue="company">
        <TabsList className="w-full sm:w-auto flex flex-wrap h-auto p-1 gap-1">
          <TabsTrigger value="company"><Building2 className="me-1.5 h-4 w-4" />{t('settings.company')}</TabsTrigger>
          <TabsTrigger value="finance"><Coins className="me-1.5 h-4 w-4" />{t('settings.finance')}</TabsTrigger>
          <TabsTrigger value="sequences"><Hash className="me-1.5 h-4 w-4" />{t('settings.sequences')}</TabsTrigger>
          <TabsTrigger value="serialFormat"><ScanBarcode className="me-1.5 h-4 w-4" />{t('settings.serialFormat')}</TabsTrigger>
          <TabsTrigger value="security"><ShieldCheck className="me-1.5 h-4 w-4" />{t('settings.security')}</TabsTrigger>
          <TabsTrigger value="backup"><DatabaseBackup className="me-1.5 h-4 w-4" />{t('settings.backup')}</TabsTrigger>
          {isDesktopApp && (
            <TabsTrigger value="updates"><Download className="me-1.5 h-4 w-4" />{t('updates.title')}</TabsTrigger>
          )}
          {canManageUsers && (
            <TabsTrigger value="users"><UsersRound className="me-1.5 h-4 w-4" />{t('users.title')}</TabsTrigger>
          )}
        </TabsList>

        {/* ---- Company ---- */}
        <TabsContent value="company">
          {!settingsReady ? settingsPending : (
          <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Building2 className="h-4 w-4 text-primary" />{t('settings.company')}</CardTitle>
              <CardDescription>{t('settings.companyHint')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <Field label={t('settings.companyName')}>
                  <Input required placeholder={t('ui.exampleMySolarStoreSal')} value={company.name ?? ''} onChange={(e) => setCompany({ ...company, name: e.target.value })} />
                </Field>
                <Field label={t('settings.tagline')}>
                  <Input placeholder={t('ui.exampleCleanEnergySolutions')} value={company.tagline ?? ''} onChange={(e) => setCompany({ ...company, tagline: e.target.value })} />
                </Field>
                <Field label={t('common.phone')}>
                  <Input required dir="ltr" placeholder="e.g. +961 1 234 567" value={company.phone ?? ''} onChange={(e) => setCompany({ ...company, phone: e.target.value })} />
                </Field>
                <Field label={t('common.email')}>
                  <Input type="email" dir="ltr" placeholder="e.g. info@solarstore.com" value={company.email ?? ''} onChange={(e) => setCompany({ ...company, email: e.target.value })} />
                </Field>
                <Field label={t('common.address')} className="md:col-span-2">
                  <Input required placeholder={t('ui.exampleBeirutLebanon')} value={company.address ?? ''} onChange={(e) => setCompany({ ...company, address: e.target.value })} />
                </Field>
                {/* Printed on POS receipts and invoices when set. */}
                <Field label={t('settings.taxNumber')}>
                  <Input dir="ltr" placeholder="e.g. 1234567-89" value={company.taxNumber ?? ''} onChange={(e) => setCompany({ ...company, taxNumber: e.target.value })} />
                </Field>
              </div>
              <div className="rounded-xl border bg-card p-4 sm:p-5 shadow-xs space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <UploadCloud className="h-4 w-4 text-primary" /> {t('settings.logo')}
                  </div>
                  <span className="text-xs text-muted-foreground">PNG, JPG or WEBP</span>
                </div>

                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void uploadLogo(file);
                  }}
                />

                {company.logoUrl ? (
                  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 rounded-xl border bg-muted/20 p-4">
                    <div className="flex items-center gap-4">
                      <div className="flex h-18 w-28 items-center justify-center overflow-hidden rounded-lg border bg-white p-2 shadow-xs shrink-0">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={company.logoUrl} alt={t('ui.companyLogo')} className="h-full w-full object-contain" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold">{company.name || t('ui.storeBrandLogo')}</div>
                        <p className="text-xs text-muted-foreground mt-0.5">{t('ui.activeCompanyLogoForInvoices')}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isUploadingLogo}
                        onClick={() => logoInputRef.current?.click()}
                        className="gap-1.5"
                      >
                        {isUploadingLogo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                        <span>{t('ui.changeLogo')}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1.5 text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => {
                          setCompany({ ...company, logoUrl: null });
                          toast.success(t('settings.logoRemoved'));
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                        <span>{t('common.remove')}</span>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div
                    onClick={() => !isUploadingLogo && logoInputRef.current?.click()}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      const file = e.dataTransfer.files?.[0];
                      if (file) void uploadLogo(file);
                    }}
                    className="group flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-muted-foreground/25 hover:border-primary/60 bg-muted/10 hover:bg-muted/30 p-6 text-center cursor-pointer transition-all"
                  >
                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary group-hover:scale-110 transition-transform">
                      {isUploadingLogo ? <Loader2 className="h-6 w-6 animate-spin" /> : <UploadCloud className="h-6 w-6" />}
                    </div>
                    <div>
                      <span className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                        {t('ui.clickToUploadStoreLogo')}
                      </span>
                      <span className="text-sm text-muted-foreground"> {t('ui.orDragAndDrop')}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">{t('ui.highResolutionPngJpgOr')}</p>
                  </div>
                )}
              </div>
              <div className="flex justify-end border-t pt-4">
                <Button onClick={() => saveSetting('company', company)}>{t('common.save')}</Button>
              </div>
            </CardContent>
          </Card>
          </>
          )}
        </TabsContent>

        {/* ---- Finance ---- */}
        <TabsContent value="finance">
          {!settingsReady ? settingsPending : (
          <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Coins className="h-4 w-4 text-primary" />{t('settings.finance')}</CardTitle>
              <CardDescription>{t('settings.financeHint')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <Field label={t('settings.defaultTaxRate')}>
                  <Input type="number" min={0} placeholder="11" value={finance.defaultTaxRatePct ?? ''} onChange={(e) => setFinance({ ...finance, defaultTaxRatePct: e.target.value === '' ? '' : Number(e.target.value) })} />
                </Field>
                <Field label={t('settings.baseCurrency')}>
                  <Input placeholder="USD" value={finance.baseCurrency ?? 'USD'} onChange={(e) => setFinance({ ...finance, baseCurrency: e.target.value })} />
                </Field>
                <Field label={t('settings.secondaryCurrency')}>
                  <Input placeholder="LBP" value={finance.secondaryCurrency ?? ''} onChange={(e) => setFinance({ ...finance, secondaryCurrency: e.target.value })} />
                </Field>
                <Field label={t('settings.exchangeRate')}>
                  <FormattedNumberInput placeholder="89500" value={finance.exchangeRate ?? ''} onChange={(e) => setFinance({ ...finance, exchangeRate: e.target.value === '' ? '' : Number(e.target.value) })} />
                </Field>
              </div>
              <div className="flex justify-end border-t pt-4">
                <Button onClick={() => saveSetting('finance', finance)}>{t('common.save')}</Button>
              </div>
            </CardContent>
          </Card>
          </>
          )}
        </TabsContent>

        {/* ---- Numbering sequences ---- */}
        <TabsContent value="sequences">
          {!sequencesReady ? sequencesPending : (
          <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Hash className="h-4 w-4 text-primary" />{t('settings.sequences')}</CardTitle>
              <CardDescription>{t('settings.sequencesHint')}</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-4">{t('audit.entity')}</TableHead>
                    <TableHead>{t('settings.prefix')}</TableHead>
                    <TableHead>{t('settings.nextNumber')}</TableHead>
                    <TableHead>{t('settings.padding')}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sequences.map((s, i) => (
                    <TableRow key={s.id}>
                      <TableCell className="ps-4 font-medium">{s.entity}</TableCell>
                      <TableCell>
                        <Input className="w-24 font-mono" value={s.prefix} onChange={(e) => setSequences(sequences.map((x, j) => (j === i ? { ...x, prefix: e.target.value } : x)))} />
                      </TableCell>
                      <TableCell>
                        <Input className="w-24" type="number" min={1} value={s.nextNumber} onChange={(e) => setSequences(sequences.map((x, j) => (j === i ? { ...x, nextNumber: e.target.value } : x)))} />
                      </TableCell>
                      <TableCell>
                        <Input className="w-20" type="number" min={1} max={10} value={s.padding} onChange={(e) => setSequences(sequences.map((x, j) => (j === i ? { ...x, padding: e.target.value } : x)))} />
                      </TableCell>
                      <TableCell className="pe-4 text-end">
                        <Button variant="outline" size="sm" onClick={() => saveSequence(s)}>{t('common.save')}</Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          </>
          )}
        </TabsContent>

        {/* ---- Serial number format ---- */}
        <TabsContent value="serialFormat">
          {!settingsReady ? settingsPending : (
          <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><ScanBarcode className="h-4 w-4 text-primary" />{t('settings.serialFormat')}</CardTitle>
              <CardDescription>{t('settings.serialFormatHint')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <Field label={t('settings.removePrefix')}>
                  <Input dir="ltr" className="font-mono" placeholder="e.g. SN-" value={serialFormat.removePrefix ?? ''} onChange={(e) => setSerialFormat({ ...serialFormat, removePrefix: e.target.value })} />
                </Field>
                <Field label={t('settings.removeSuffix')}>
                  <Input dir="ltr" className="font-mono" placeholder={t('ui.exampleEol')} value={serialFormat.removeSuffix ?? ''} onChange={(e) => setSerialFormat({ ...serialFormat, removeSuffix: e.target.value })} />
                </Field>
                <Field label={t('settings.stripChars')} hint={t('settings.stripCharsHint')}>
                  <Input dir="ltr" className="font-mono" placeholder="e.g. #- " value={serialFormat.stripChars ?? ''} onChange={(e) => setSerialFormat({ ...serialFormat, stripChars: e.target.value })} />
                </Field>
                <Field label={t('settings.keepLastChars')}>
                  <Input type="number" min={0} placeholder="e.g. 12" value={serialFormat.keepLastN ?? ''} onChange={(e) => setSerialFormat({ ...serialFormat, keepLastN: e.target.value === '' ? '' : Number(e.target.value) })} />
                </Field>
                <Field label={t('settings.caseTransform')}>
                  <Select value={serialFormat.case ?? 'AS_IS'} onChange={(e) => setSerialFormat({ ...serialFormat, case: e.target.value })}>
                    <option value="AS_IS">{t('settings.caseAsIs')}</option>
                    <option value="UPPER">{t('settings.caseUpper')}</option>
                    <option value="LOWER">{t('settings.caseLower')}</option>
                  </Select>
                </Field>
              </div>
              <div className="rounded-md border bg-muted/30 p-3 text-sm">
                <div className="mb-1 text-xs text-muted-foreground">{t('settings.serialFormatPreview')}</div>
                <div dir="ltr" className="font-mono">
                  "SN#00123-A7" → <b className="text-primary">"{previewSerialFormat('SN#00123-A7', serialFormat) || '—'}"</b>
                </div>
              </div>
              <div className="flex justify-end gap-2 border-t pt-4">
                <Button
                  variant="outline"
                  onClick={() => {
                    setScanResult(null);
                    setTestScanOpen(true);
                  }}
                >
                  <ScanBarcode /> {t('settings.testScan')}
                </Button>
                <Button onClick={() => saveSetting('serialFormat', serialFormat)}>{t('common.save')}</Button>
              </div>
            </CardContent>
          </Card>

          <Dialog open={testScanOpen} onOpenChange={setTestScanOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t('settings.testScan')}</DialogTitle>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">{t('settings.testScanHint')}</p>
              <BarcodeScanner
                extract={false}
                onDecode={(raw, format) => setScanResult({ raw, format, extracted: extractSerial(raw) })}
              />
              {scanResult && (
                <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">{t('settings.detectedFormat')}</span>
                    <b className="font-mono">{scanResult.format ?? '—'}</b>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">{t('settings.rawValue')}</span>
                    <b dir="ltr" className="break-all text-end font-mono">{scanResult.raw}</b>
                  </div>
                  {scanResult.extracted !== scanResult.raw && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="shrink-0 text-muted-foreground">{t('settings.extractedValue')}</span>
                      <b dir="ltr" className="break-all text-end font-mono">{scanResult.extracted}</b>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3 border-t pt-2">
                    <span className="shrink-0 text-muted-foreground">{t('settings.finalSavedValue')}</span>
                    <b dir="ltr" className="break-all text-end font-mono text-primary">
                      {previewSerialFormat(scanResult.extracted, serialFormat) || '—'}
                    </b>
                  </div>
                </div>
              )}
              <DialogFooter>
                {scanResult && (
                  <Button variant="outline" onClick={() => setScanResult(null)}>{t('settings.testScanAgain')}</Button>
                )}
                <Button variant="outline" onClick={() => setTestScanOpen(false)}>{t('common.close')}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          </>
          )}
        </TabsContent>

        {/* ---- Security ---- */}
        <TabsContent value="security">
          <div className="space-y-4">
            <AccountSettings />

            {/* Login history */}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><History className="h-4 w-4 text-primary" />{t('settings.loginHistory')}</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <DataTable
                  endpoint="/auth/login-history"
                  searchable={false}
                  columns={[
                    { key: 'createdAt', label: t('audit.when'), render: (r) => <span className="text-xs">{fmtDateTime(r.createdAt)}</span> },
                    { key: 'email', label: t('common.email') },
                    {
                      key: 'success', label: t('common.status'),
                      render: (r) => <Badge variant={r.success ? 'success' : 'destructive'}>{r.success ? t('settings.success') : t('settings.failed')}</Badge>,
                    },
                    { key: 'ip', label: 'IP', render: (r) => <span className="font-mono text-xs">{r.ip ?? '—'}</span> },
                  ]}
                />
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ---- Backup & restore ---- */}
        {canManageUsers && (
          <TabsContent value="users">
            <UsersManager />
          </TabsContent>
        )}

        {isDesktopApp && (
          <TabsContent value="updates">
            <DesktopUpdates />
            <DesktopFreshCopy />
          </TabsContent>
        )}

        <TabsContent value="backup">
          <div className="space-y-4">
            {backupReady ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><HardDrive className="h-4 w-4 text-primary" />{t('settings.backupStatus')}</CardTitle>
                <CardDescription>{t('settings.backupHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-md border bg-muted/30 p-3 text-sm">
                    <div className="mb-1 flex items-center gap-1.5 text-muted-foreground">
                      {backup?.lastBackup?.status === 'SUCCESS' ? <CheckCircle2 className="h-3.5 w-3.5 text-green-600" /> : <XCircle className="h-3.5 w-3.5 text-destructive" />}
                      {t('settings.lastBackup')}
                    </div>
                    {backup?.lastBackup ? (
                      <>
                        <div className="font-medium">{fmtDateTime(backup.lastBackup.createdAt)}</div>
                        <div className="text-xs text-muted-foreground">
                          {t('settings.backupSummary', { tables: backup.lastBackup.tableCount, rows: backup.lastBackup.rowCount, size: (backup.lastBackup.sizeBytes / 1024).toFixed(1) })}
                        </div>
                      </>
                    ) : (
                      <div className="text-muted-foreground">{t('settings.neverBackedUp')}</div>
                    )}
                  </div>
                  <div className="rounded-md border bg-muted/30 p-3 text-sm">
                    <div className="mb-1 text-muted-foreground">{t('settings.lastRestore')}</div>
                    {backup?.lastRestore ? (
                      <>
                        <div className="font-medium">{fmtDateTime(backup.lastRestore.createdAt)}</div>
                        <div className="text-xs text-muted-foreground">{t('settings.restoreSummary', { tables: backup.lastRestore.tableCount, rows: backup.lastRestore.rowCount })}</div>
                      </>
                    ) : (
                      <div className="text-muted-foreground">{t('settings.neverRestored')}</div>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 border-t pt-4">
                  <Button onClick={runBackupNow} disabled={backupBusy}>
                    <PlayCircle /> {t('settings.backupNow')}
                  </Button>
                  <Button variant="outline" onClick={doDownload} disabled={!backup?.hasLocalFile}>
                    <Download /> {t('settings.downloadBackup')}
                  </Button>
                </div>
              </CardContent>
            </Card>
            ) : backupError ? (
              <LoadError error={backupError} onRetry={loadBackup} />
            ) : (
              <Skeleton className="h-40" />
            )}

            {/* CSV copy on this PC — separate from the restorable snapshot above. */}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><FileSpreadsheet className="h-4 w-4 text-primary" />{t('backup.csvExport')}</CardTitle>
                <CardDescription>{t('backup.csvHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={csvDaily}
                    onChange={(e) => {
                      setCsvDaily(e.target.checked);
                      localStorage.setItem(CSV_BACKUP_ENABLED_KEY, e.target.checked ? '1' : '0');
                    }}
                  />
                  {t('backup.csvDaily')}
                </label>
                <Button variant="outline" onClick={doCsvExport} disabled={csvBusy}>
                  <Download /> {t('backup.csvExport')}
                </Button>
              </CardContent>
            </Card>

            {backupReady && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><DatabaseBackup className="h-4 w-4 text-primary" />{t('settings.backupSchedule')}</CardTitle>
                <CardDescription>{t('settings.backupScheduleHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4" checked={!!schedule.enabled} onChange={(e) => setSchedule({ ...schedule, enabled: e.target.checked })} />
                  {t('settings.backupEnabled')}
                </label>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label={t('settings.backupDay')}>
                    <Select
                      disabled={!schedule.enabled}
                      // '' carries "every day", which the API expresses as null —
                      // a weekday number would pin it to one day a week.
                      value={schedule.dayOfWeek === null || schedule.dayOfWeek === undefined ? '' : schedule.dayOfWeek}
                      onChange={(e) =>
                        setSchedule({ ...schedule, dayOfWeek: e.target.value === '' ? null : Number(e.target.value) })
                      }
                    >
                      <option value="">{t('settings.everyDay')}</option>
                      {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                        <option key={d} value={d}>{t(`settings.weekday.${d}`)}</option>
                      ))}
                    </Select>
                  </Field>
                  <Field label={t('settings.backupTime')}>
                    <Input
                      type="time"
                      disabled={!schedule.enabled}
                      value={`${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`}
                      onChange={(e) => {
                        const [h, m] = e.target.value.split(':').map(Number);
                        setSchedule({ ...schedule, hour: h || 0, minute: m || 0 });
                      }}
                    />
                  </Field>
                </div>
                <div className="flex justify-end border-t pt-4">
                  <Button onClick={saveSchedule}>{t('common.save')}</Button>
                </div>
              </CardContent>
            </Card>
            )}

            <Card className="border-destructive/30 shadow-xs">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <RotateCcw className="h-4 w-4 text-destructive" />
                  {t('settings.restore')}
                </CardTitle>
                <CardDescription>{t('settings.restoreHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                {/* 1. Restore from Server Storage */}
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-xl border bg-muted/20 p-4">
                  <div className="space-y-0.5">
                    <div className="text-sm font-semibold flex items-center gap-2">
                      <HardDrive className="h-4 w-4 text-muted-foreground" />
                      {t('ui.restoreFromServerStorage')}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('ui.restoresAllDatabaseTablesFrom')}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    className="text-destructive border-destructive/30 hover:bg-destructive/10 shrink-0 gap-1.5"
                    onClick={() => setRestoreLocalOpen(true)}
                    disabled={!backup?.hasLocalFile || backupBusy}
                  >
                    <RotateCcw className="h-4 w-4" />
                    <span>{t('settings.restoreFromLocal')}</span>
                  </Button>
                </div>

                {backup?.hasUndo && (
                  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-xl border bg-muted/20 p-4">
                    <p className="text-xs text-muted-foreground">{t('settings.undoRestoreHint')}</p>
                    <Button
                      variant="outline"
                      className="shrink-0 gap-1.5"
                      onClick={() => setRestoreUndoOpen(true)}
                      disabled={backupBusy}
                    >
                      <History className="h-4 w-4" />
                      <span>{t('settings.undoRestore')}</span>
                    </Button>
                  </div>
                )}

                {/* 2. Upload & Restore from Custom File / ZIP Archive */}
                <div className="space-y-3 border-t pt-4">
                  <div className="text-sm font-semibold flex items-center gap-2">
                    <FileArchive className="h-4 w-4 text-primary" />
                    {t('ui.restoreFromBackupArchiveZip')}
                  </div>

                  <input
                    ref={restoreInputRef}
                    type="file"
                    accept=".zip,.gz,.json.gz,.csv"
                    className="hidden"
                    onChange={(e) => setRestoreFile(e.target.files?.[0] ?? null)}
                  />

                  {restoreFile ? (
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-xl border-2 border-primary/30 bg-primary/5 p-4">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                          <FileArchive className="h-5 w-5" />
                        </div>
                        <div className="min-w-0">
                          <div className="text-sm font-bold truncate">{restoreFile.name}</div>
                          <div className="text-xs text-muted-foreground font-mono">
                            {t('ui.mbReadyToRestore', { v0: (restoreFile.size / 1024 / 1024).toFixed(2) })}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setRestoreFile(null);
                            if (restoreInputRef.current) restoreInputRef.current.value = '';
                          }}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <X className="h-4 w-4" />
                          <span className="sr-only">{t('common.remove')}</span>
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={() => setRestoreUploadOpen(true)}
                          disabled={backupBusy}
                          className="gap-1.5"
                        >
                          <Upload className="h-4 w-4" />
                          <span>{t('settings.restoreFromFile')}</span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div
                      onClick={() => restoreInputRef.current?.click()}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        const file = e.dataTransfer.files?.[0];
                        if (file) setRestoreFile(file);
                      }}
                      className="group flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-muted-foreground/25 hover:border-primary/60 bg-muted/10 hover:bg-muted/30 p-6 text-center cursor-pointer transition-all"
                    >
                      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary group-hover:scale-110 transition-transform">
                        <FileArchive className="h-6 w-6" />
                      </div>
                      <div>
                        <span className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                          {t('ui.clickToSelectBackupArchive')}
                        </span>
                        <span className="text-sm text-muted-foreground"> {t('ui.orDragDropZipCsv')}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t.rich('ui.supportedBackupFiles', { b: (chunks) => <span className="font-mono font-semibold">{chunks}</span> })}
                      </p>
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>

            {backupReady && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><History className="h-4 w-4 text-primary" />{t('settings.backupHistory')}</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="ps-4">{t('audit.when')}</TableHead>
                      <TableHead>{t('settings.backupType')}</TableHead>
                      <TableHead>{t('common.status')}</TableHead>
                      <TableHead className="text-end">{t('settings.backupTables')}</TableHead>
                      <TableHead className="text-end">{t('settings.backupRows')}</TableHead>
                      <TableHead className="text-end">{t('settings.backupSize')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(backup?.history ?? []).length === 0 && (
                      <TableRow>
                        <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{t('settings.neverBackedUp')}</TableCell>
                      </TableRow>
                    )}
                    {(backup?.history ?? []).map((h: any) => (
                      <TableRow key={h.id} title={h.error ?? undefined}>
                        <TableCell className="ps-4 text-xs">{fmtDateTime(h.createdAt)}</TableCell>
                        <TableCell>{h.type === 'BACKUP' ? t('settings.backupTypeBackup') : t('settings.backupTypeRestore')}</TableCell>
                        <TableCell>
                          <Badge variant={h.status === 'SUCCESS' ? 'success' : 'destructive'}>
                            {h.status === 'SUCCESS' ? t('settings.success') : t('settings.failed')}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-end tabular-nums">{h.tableCount ?? '—'}</TableCell>
                        <TableCell className="text-end tabular-nums">{h.rowCount ?? '—'}</TableCell>
                        <TableCell className="text-end tabular-nums">{h.sizeBytes ? `${(h.sizeBytes / 1024).toFixed(1)} KB` : '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            )}
          </div>

          <ConfirmDialog
            open={restoreLocalOpen}
            onOpenChange={setRestoreLocalOpen}
            title={t('settings.restore')}
            description={t('settings.restoreConfirm')}
            requireText={t('settings.restoreWord')}
            onConfirm={doRestoreLocal}
          />
          <ConfirmDialog
            open={restoreUploadOpen}
            onOpenChange={setRestoreUploadOpen}
            title={t('settings.restore')}
            description={t('settings.restoreConfirm')}
            requireText={t('settings.restoreWord')}
            onConfirm={doRestoreUpload}
          />
          <ConfirmDialog
            open={restoreUndoOpen}
            onOpenChange={setRestoreUndoOpen}
            title={t('settings.undoRestore')}
            description={t('settings.restoreConfirm')}
            requireText={t('settings.restoreWord')}
            onConfirm={doRestoreUndo}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
