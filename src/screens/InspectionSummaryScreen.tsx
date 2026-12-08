import { reportInspectorName } from '../services/web/reportRules';
import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Modal,
  Platform,
  TextInput,
  Image,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../types/navigation';
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { exportNspireExcel } from '../utils/nspireExcelExport';
import { enhancedNspirePDFService } from '../services/enhancedNspirePDFService';
import {
  collectGeneralComments,
  generalCommentHeading,
  generalCommentDedupeToken,
  isGeneralCommentFinding,
  withoutGeneralComments,
} from '../services/web/generalComments';
import {
  CERTIFICATE_STATEMENT,
  COUNT_COLUMNS,
  INSPECTION_TYPE,
  formatPoints,
  findingsFromProgress,
  findingFacts,
  findingPictures,
  findingSeverity,
  uniqueReportFindings,
  propertyBuildings,
  reportScores,
  rowRules,
  sampleSize as sampleSizeFor,
  scoreArea,
  propertyUnitNames,
  areaChecklistResults,
  unitChecklistResults,
  unitChecklistLabel,
  reportBuilding,
  unitLabel,
} from '../services/web/reportRules';
import inspectionService from '../services/inspectionService';
import { countInspectedUnits } from '../utils/inspectionProgressUtils';
import { storeData, getData } from '../utils/storage';
import { stripeService } from '../utils/stripeService';
import { resolveUnlockReference } from '../utils/stripeUnlock';
import { usePaymentLink } from '../hooks/usePaymentLink';
import { api } from '../services/api';
import authService from '../services/authService';
import { IN_PROGRESS_SUMMARY_ENABLED } from '../config/featureFlags';

type InspectionSummaryScreenNavigationProp = NativeStackNavigationProp<
  RootStackParamList,
  'InspectionSummary'
>;
type InspectionSummaryScreenRouteProp = RouteProp<RootStackParamList, 'InspectionSummary'>;

/**
 * The severity a saved deficiency's report row prints. Its points -- PTS,
 * points lost, possible score -- come from the report's own rules
 * (services/web/reportRules, the web's file), which the score card on this
 * screen reads too, so the screen cannot disagree with the report it makes.
 */
const reportRowSeverity = findingSeverity;

interface Props {
  navigation: InspectionSummaryScreenNavigationProp;
  route: InspectionSummaryScreenRouteProp;
}

const InspectionSummaryScreen = ({ navigation, route }: Props) => {
  const { property, selectedUnits, buildingId, inspectionData, currentUnit: routeCurrentUnit, inspectionId: routeInspectionId } = route.params;
  const [activeTab, setActiveTab] = useState<'summary' | 'deficiencies'>('summary');
  const [exportingPDF, setExportingPDF] = useState(false);
  const [exportingHTML, setExportingHTML] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [previewModalVisible, setPreviewModalVisible] = useState(false);
  const [previewHtml, setPreviewHtml] = useState('');
  const [localDeficiencies, setLocalDeficiencies] = useState<any[]>(
    inspectionData?.deficiencies || []
  );

  const [serverFindings, setServerFindings] = useState<any[]>([]);
  const mergedDeficiencies = uniqueReportFindings([...serverFindings, ...localDeficiencies], generalCommentDedupeToken);

  // Use the real inspection ID from route params, or derive a stable per-property+building ID.
  // Never use a hardcoded ID — that causes all inspections to share the same unlock record.
  const propertyId = property?._id || property?.id || property?.propertyId || 'unknown';
  const inspectionId = routeInspectionId || `${propertyId}_${buildingId || 'default'}`;
  // `inspectionId` above is a label for the header and the report filename; no
  // such record exists on the server, so payment must not go through it.
  const unlockReference = resolveUnlockReference(routeInspectionId, property);

  // The free route alongside the paid one: an address to mail the finished
  // PDF and spreadsheet to. No payment and no limit.
  const [showFreeEmailBox, setShowFreeEmailBox] = useState(false);
  const [freeEmail, setFreeEmail] = useState('');
  const [sendingFreeReport, setSendingFreeReport] = useState(false);

  const handleSendFreeReport = async () => {
    const address = freeEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      Alert.alert('Check the address', 'Please enter a valid email address.');
      return;
    }
    if (!unlockReference) {
      Alert.alert('Not saved yet', 'This inspection has not been saved to the server yet.');
      return;
    }

    setSendingFreeReport(true);
    try {
      // The same report the exports on this screen build. It is often
      // assembled from progress data with no saved inspection behind it, and
      // an id alone then finds nothing to send.
      const reportData = await buildReportData();

      // No /api here: the client's base URL already ends in it. With the prefix
      // this was requested as /api/api/... and came back "Route not found".
      const data: any = await api.post(`/inspections/${unlockReference}/email-report`, {
        email: address,
        report: reportData,
      });
      Alert.alert(
        'Sent',
        data?.pdfIncluded === false
          ? `Sent to ${address}. The PDF could not be built this time, so the spreadsheet went on its own.`
          : `The report has been sent to ${address}.`
      );
      setShowFreeEmailBox(false);
      setFreeEmail('');
    } catch (error: any) {
      console.error('Free report email error:', error);
      Alert.alert('Could not send', error?.message || 'Please try again.');
    } finally {
      setSendingFreeReport(false);
    }
  };
  // One key for both the load and the save. The two sites used to build it
  // differently (one dropped the propertyId fallback, both dropped the
  // buildingId one), so resumed progress could be written where it is never read.
  const saveKey = `saved_inspection_${propertyId}_${buildingId || 'default'}`;
  const inspectionDate = new Date().toLocaleDateString();

  // ── Payment State ────────────────────────────────────────────────
  const [isReportUnlocked, setIsReportUnlocked] = useState(false);
  const [paymentModalVisible, setPaymentModalVisible] = useState(false);
  const [checkingUnlock, setCheckingUnlock] = useState(true);
  const pendingExportAction = useRef<'pdf' | 'html' | 'excel' | null>(null);
  // Holds latest export function references so a deferred export always calls
  // the current render's version rather than a stale closure.
  const exportFnRefs = useRef<{ pdf: () => void; html: () => void; excel: () => void }>({
    pdf: () => {},
    html: () => {},
    excel: () => {},
  });

  // ── Auto-show payment modal when user is coming from inspection flow ──
  // If there are deficiencies and user navigates here via inspection, show payment modal
  const [showPaymentOnMount, setShowPaymentOnMount] = useState(false);
  const hasDeficienciesToExport = mergedDeficiencies.length > 0;

  // Web parity: a general comment is an observation, not a deficiency. It is
  // saved among the deficiencies, but on this screen it has no row, no
  // severity and no points -- it is listed in a card of its own. Nothing set
  // the flag this used to look for, so a general comment was scored as a Low
  // deficiency and counted as one.
  const deficiencyItems = withoutGeneralComments(mergedDeficiencies);
  const generalComments = collectGeneralComments(mergedDeficiencies);

  // Where a saved deficiency was found. Its report row prints these, and it is
  // scored and counted by them.
  const rowArea = (defItem: any): string => {
    const area = findingFacts(defItem).area;
    if (area) return area === 'outside' ? 'Outside' : area === 'inside' ? 'Inside' : 'Units';
    return inspectionData?.isOutsideInspection ? 'Outside' : inspectionData?.location === 'Inside' ? 'Inside' : 'Units';
  };
  const rowUnit = (defItem: any): string =>
    findingFacts(defItem).unit || (rowArea(defItem) === 'Units' ? selectedUnits.join(', ') || 'Unit Multiple' : '-');
  const rowBuilding = (defItem: any): string =>
    String(defItem?.building || defItem?.buildingInspectionId || buildingId || 'B1');

  // The units inspected, for the counts on this screen and in the report: the
  // units with a record of their own on the server, and the units something
  // was found or noted in. Offline only the second kind is known.
  const [areaChecklist, setAreaChecklist] = useState<ReturnType<typeof areaChecklistResults>>([]);
  const [unitChecklist, setUnitChecklist] = useState<ReturnType<typeof unitChecklistResults>>([]);
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      inspectionService.getAllProgress({ propertyId, timeoutMs: 8000 }).catch(() => null),
      inspectionService.getInspections({ property: propertyId, status: 'completed' }).catch(() => null),
    ]).then(([progress, completed]) => {
      if (cancelled) return;
      if (progress?.success) {
        setAreaChecklist(areaChecklistResults(progress.progress));
        setUnitChecklist(unitChecklistResults(progress.progress, propertyUnitNames(property)));
      }
      if (!progress?.success && !completed?.success) return;

      const finalized = (completed?.inspections || []).map((inspection: any) => ({
        buildingId: inspection.building?.name || inspection.buildingId || inspection.building,
        unitId: inspection.unit?.name || inspection.unitId || inspection.unit,
        inspectionType: inspection.inspectionType,
        inspectionData: { findings: inspection.findings || inspection.deficiencies },
      }));
      setServerFindings(findingsFromProgress([...finalized, ...(progress?.progress || [])]));
    });
    return () => {
      cancelled = true;
    };
  }, [propertyId, property]);
  const unitsInspected = countInspectedUnits(property, [
    ...unitChecklist,
    ...mergedDeficiencies.filter((d: any) => scoreArea(rowArea(d)) === 'unit')
      .map((d: any) => ({ building: rowBuilding(d), unit: rowUnit(d) })),
  ]);
  const totalUnits = Number(property?.units ?? property?.totalUnits ?? 0) || 0;
  // The sample size: what a deficiency's points are divided by.
  const sampleSize = sampleSizeFor(totalUnits);
  const buildingNames = propertyBuildings({
    ...property,
    buildings: property?.buildings ?? property?.totalBuildings,
  });
  const unitNames = propertyUnitNames(property);
  const checklistRows = [
    ...areaChecklist.map(row => ({
      building: reportBuilding(row.building, buildingNames),
      label: row.area === 'inside' ? 'Inside' : 'Outside',
      result: row,
      key: JSON.stringify([row.building, 'area', row.area]),
    })),
    ...unitChecklist.map(row => {
      const building = reportBuilding(row.building, buildingNames);
      return {
        building,
        label: unitLabel(unitNames, building, row.building, row.unit),
        result: row,
        key: JSON.stringify([row.building, 'unit', row.unit]),
      };
    }),
  ];
  const inspectionCounts = {
    buildings: buildingNames.length,
    units: totalUnits,
    sampleSize,
    unitsInspected,
  };

  // On mount: load any previously saved deficiencies and merge with the new ones
  useEffect(() => {
    const loadAndMerge = async () => {
      try {
        const saved = await getData(saveKey);

        // IMPORTANT: Do NOT re-stamp _area/_unit on saved deficiencies.
        // They already have their original area from when they were saved.
        // Only stamp new deficiencies that don't have _area set.
        if (saved?.deficiencies && Array.isArray(saved.deficiencies) && saved.deficiencies.length > 0) {
          // Deduplicate by deficiencyQRId; saved ones first, then new ones not already present
          const existingIds = new Set(saved.deficiencies.map((d: any) => d.deficiencyQRId).filter(Boolean));
          // Stamp currentArea/unit ONLY on new deficiencies that don't already have _area
          const incoming = (inspectionData?.deficiencies || []).map((d: any) => {
            if (d._area !== undefined) {
              // Already has area - preserve it
              return d;
            }
            // New deficiency without area - stamp it
            const currentArea: string = inspectionData?.isOutsideInspection
              ? 'Outside'
              : (inspectionData?.location === 'Inside' ? 'Inside' : 'Units');
            const currentUnit = (currentArea === 'Inside' || currentArea === 'Outside')
              ? '-'
              : (selectedUnits.join(', ') || 'Unit Multiple');
            return { ...d, _area: currentArea, _unit: currentUnit };
          });
          const uniqueNew = incoming.filter((d: any) => !existingIds.has(d.deficiencyQRId));
          setLocalDeficiencies([...saved.deficiencies, ...uniqueNew]);
        } else {
          // No saved data - stamp all incoming deficiencies with current area
          const currentArea: string = inspectionData?.isOutsideInspection
            ? 'Outside'
            : (inspectionData?.location === 'Inside' ? 'Inside' : 'Units');
          const currentUnit = (currentArea === 'Inside' || currentArea === 'Outside')
            ? '-'
            : (selectedUnits.join(', ') || 'Unit Multiple');
          const incoming = (inspectionData?.deficiencies || []).map((d: any) => ({
            ...d,
            _area: d._area || currentArea,
            _unit: d._unit !== undefined ? d._unit : currentUnit,
          }));
          if (incoming.length > 0) {
            setLocalDeficiencies(incoming);
          }
        }
      } catch (e) {
        console.warn('Could not load saved inspection data:', e);
      }
    };
    loadAndMerge();
  }, []);

  // ── Is this report already paid for? ─────────────────────────────
  useEffect(() => {
    let mounted = true;

    (async () => {
      const unlocked = unlockReference
        ? await stripeService.checkUnlockStatus(unlockReference)
        : false;
      if (!mounted) return;
      if (unlocked) setIsReportUnlocked(true);
      setCheckingUnlock(false);
    })();

    return () => { mounted = false; };
  }, [unlockReference]);

  // ── Auto-show payment modal on mount if coming from inspection flow ──
  useEffect(() => {
    // Check if user is coming from inspection flow (has deficiencies and is not yet unlocked)
    if (hasDeficienciesToExport && !isReportUnlocked && !checkingUnlock) {
      // Small delay to let the screen render first
      const timer = setTimeout(() => {
        setPaymentModalVisible(true);
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [hasDeficienciesToExport, isReportUnlocked, checkingUnlock]);

  /**
   * Run whichever export the user was blocked on, now that the report is unlocked.
   * Reads exportFnRefs (refreshed every render) so it is never a stale closure.
   */
  const runPendingExport = () => {
    const action = pendingExportAction.current;
    if (!action) return;
    pendingExportAction.current = null;
    setTimeout(() => exportFnRefs.current[action](), 500);
  };

  // ── Stripe: the payer gets a checkout link by email ───────────────
  // No card is entered in the app. Once the link is paid, the hook's poll
  // flips the unlock and the export the user was blocked on runs itself.
  const payment = usePaymentLink(unlockReference, () => {
    setIsReportUnlocked(true);
    setPaymentModalVisible(false);
    Alert.alert('Payment Successful', 'Report unlocked. Your download will start now.');
    runPendingExport();
  }, paymentModalVisible);

  const handleSendPaymentLink = async () => {
    const ok = await payment.send();
    if (!ok && payment.error) Alert.alert('Error', payment.error);
  };

  // Any payment in flight — the modal must not be dismissible mid-flow.
  const paymentBusy = payment.sending;

  /**
   * Gate an export action behind payment.
   * If unlocked, runs the callback directly; otherwise opens the payment modal
   * and remembers which export to run once payment lands.
   *
   * Web used to skip the gate outright because Play Billing was native-only.
   * Stripe checkout works on every platform, so the gate now applies everywhere.
   */
  const gateExport = (action: 'pdf' | 'html' | 'excel', callback: () => void) => {
    if (isReportUnlocked) {
      callback();
    } else {
      pendingExportAction.current = action;
      setPaymentModalVisible(true);
    }
  };

  // Calculate actual deficiency counts from mergedDeficiencies
  const deficiencyCounts = {
    lifeThreadening: deficiencyItems.filter((d: any) =>
      reportRowSeverity(d) === 'Life-Threatening'
    ).length,
    severe: deficiencyItems.filter((d: any) =>
      reportRowSeverity(d) === 'Severe'
    ).length,
    moderate: deficiencyItems.filter((d: any) =>
      reportRowSeverity(d) === 'Moderate'
    ).length,
    low: deficiencyItems.filter((d: any) =>
      reportRowSeverity(d) === 'Low'
    ).length,
    // Web parity: the summary also splits repeats from new findings.
    repeat: deficiencyItems.filter((d: any) =>
      !!(d.repeatIndicator ?? d.repeat ?? d.deficiency?.repeatIndicator)
    ).length,
  };

  // Scores, by the report's own rules (services/web/reportRules): the property
  // starts at 100 -- outside 25, inside 25, units 50 -- each deficiency loses
  // it its points over the sample size, the calculated score is the points
  // lost, and the final score is what is left of the 100. The card and the
  // report rows are scored by the same call, so they cannot disagree.
  const totalDeficiencies = deficiencyItems.length;
  const rowScore = (defItem: any) =>
    rowRules({ ...defItem, area: rowArea(defItem), severity: reportRowSeverity(defItem) }, sampleSize);
  const scores = reportScores(
    deficiencyItems.map((d: any) => ({ ptsLost: rowScore(d).ptsLost, area: rowArea(d) })),
  );

  const preliminaryScore = scores.preliminary;
  const calculatedScore = scores.calculated;
  const finalScore = scores.final;
  const isPassing = finalScore >= 60;

  // What this screen holds, written back to the device before it is left, so
  // that leaving loses nothing.
  const keepDeficienciesOnDevice = async () => {
    const nextArea: string = inspectionData?.isOutsideInspection
      ? 'Outside'
      : (inspectionData?.location === 'Inside' ? 'Inside' : 'Units');
    const nextUnit = (nextArea === 'Inside' || nextArea === 'Outside')
      ? '-'
      : (selectedUnits.join(', ') || routeCurrentUnit || 'Unit Multiple');

    try {

      // Stamp _area / _unit on each deficiency so they survive future merges.
      // Photos stay as file URIs: inlining them as base64 read every photo in
      // full, all at once, and wrote them into one AsyncStorage row that grew
      // with each unit until the app froze and was killed.
      const deficienciesWithImages = localDeficiencies.map((defItem: any) => ({
        ...defItem,
        _area: defItem._area || nextArea,
        _unit: defItem._unit !== undefined ? defItem._unit : nextUnit,
        imageUri: defItem.imageUri || defItem.imageUrl || null,
      }));
      await storeData(saveKey, {
        deficiencies: deficienciesWithImages,
        savedAt: new Date().toISOString(),
      });
    } catch (e) {
      console.warn('Could not save inspection data:', e);
    }
  };

  const handleContinueInspection = async () => {
    await keepDeficienciesOnDevice();

    // Back to the building's categories (Outside / Inside / Units), the screen
    // the inspection was being done from, as the web's CONTINUE INSPECTION
    // returns to that building's page.
    navigation.navigate('InspectionCategories', {
      property,
      propertyId: String(property?._id || property?.id || property?.propertyId || ''),
      selectedUnits,
      buildingId: buildingId || 'default',
    });
  };

  // Web parity (summary page, handleBackToInspection): Back goes to the
  // property screen, where the buildings are listed. The header arrow used to
  // throw the whole stack away and land on the Dashboard.
  const handleBackToProperty = async () => {
    await keepDeficienciesOnDevice();

    const units = Number((property as any)?.calculatedUnits ?? property?.units ?? 0) || 0;
    navigation.navigate('BuildingInspection' as any, {
      property,
      calculatedUnits: (property as any)?.calculatedUnits,
      selectedUnits: Array.from({ length: units }, (_, i) => `Unit ${String(i + 1).padStart(3, '0')}`),
      coverage: (property as any)?.inspectionCoverage,
    });
  };

  /**
   * "View Report" shows the real NSPIRE report, exactly as web does:
   * its button calls setShowPdfPreview(true), and that modal renders
   * getEnhancedReportHTML(report) over the WHOLE report — the lock gates
   * exporting, not looking. The short hand-built card this used to show left
   * the app's preview nothing like the web one.
   */
  const handlePreviewReport = async () => {
    setPreviewHtml('');
    setPreviewModalVisible(true);
    try {
      const reportData = await buildReportData();
      setPreviewHtml(
        await enhancedNspirePDFService.generateWebHTMLPreviewAsync(reportData, {
          includeImages: true,
          imageQuality: 'high',
          colorCodingSeverity: true,
          includeSummaryPage: true,
          includeDetailedDeficiencies: true,
          includeCertification: true,
          pageSize: 'letter',
          orientation: 'portrait',
        }),
      );
    } catch (error) {
      console.error('Could not build the report preview:', error);
      setPreviewModalVisible(false);
      Alert.alert('Preview unavailable', 'Unable to prepare the report. Please try again.');
    }
  };

  const buildReportData = async () => {
    const deficienciesArray: any[] = [];
    // General comments, with the picture a row would have carried.
    const commentFindings: any[] = [];
    const buildingName = property.name || buildingId || 'B1';
    const user: any = await authService.getCurrentUser().catch(() => null);
    const inspectorName: string =
      reportInspectorName(user?.fullName, user?.professionalRole)
      || [user?.firstName, user?.lastName].filter(Boolean).join(' ')
      || user?.email?.split('@')[0]
      || 'Inspector';

    if (mergedDeficiencies.length > 0) {
      for (let i = 0; i < mergedDeficiencies.length; i++) {
        const defItem = mergedDeficiencies[i];
        const deficiency = defItem?.deficiency || {};

        const facts = findingFacts(defItem);
        const photos = await Promise.all(findingPictures(defItem).map(async (photo) => {
          if (/^(https?:|data:)/i.test(photo) || Platform.OS === 'web') return photo;
          try {
            const base64 = await FileSystem.readAsStringAsync(photo, {
              encoding: FileSystem.EncodingType.Base64,
            });
            return base64 ? `data:image/${photo.toLowerCase().endsWith('.png') ? 'png' : 'jpeg'};base64,${base64}` : photo;
          } catch {
            return photo;
          }
        }));
        const finalImageUri = photos[0] || undefined;

        // A general comment goes to the report's comments block, not into a
        // deficiency row.
        if (isGeneralCommentFinding(defItem)) {
          commentFindings.push({ ...defItem, imageUrl: undefined, imageUri: finalImageUri, photos });
          continue;
        }
        // The deficiency's own saved area and unit (_area, _unit) when it has
        // them, the current session's otherwise.
        const inspectionArea: string = rowArea(defItem);
        const isGC = !!(defItem as any).isGeneralComment;
        const defUnit: string = rowUnit(defItem);
        // PTS, points lost, possible score, repair time and date.
        const rules = rowScore(defItem);

        deficienciesArray.push({
          id: defItem.id || `DEF-${i + 1}`,
          deficiencyQRId: defItem.deficiencyQRId || '',
          // The building it was found in: the report has a block for each.
          building: rowBuilding(defItem),
          unit: defUnit,
          room: defItem.location || 'Multiple',
          area: inspectionArea,
          itemName: defItem.itemName || inspectionData?.itemName || '',
          isGeneralComment: isGC,
          deficiencyName: isGC ? 'General Comment' : (facts.name || 'Deficiency'),
          nspireCode: isGC ? '-' : (deficiency.code || 'U-1'),
          codeReference: isGC ? '' : (deficiency.codeReference || ''),
          deficiencyDetails: isGC ? '-' : (facts.details || 'Damaged or vandalized'),
          comments: defItem.note || (isGC ? '' : (deficiency.aiAnalysis || 'AI analyzed')),
          note: defItem.note || '',
          // What the deficiency takes off the score: its PTS over the sample size.
          deductionPts: rules.ptsLost,
          ...rules,
          repairTimeline: rules.repairTime,
          repeatIndicator: false,
          severity: isGC ? '-' : reportRowSeverity(defItem),
          inspectedDate: inspectionDate,
          inspectedTime: new Date().toLocaleTimeString(),
          inspectorId: 'INS-001',
          imageUri: finalImageUri,
          photos,
          status: 'Open' as const,
        });
      }
    }

    const defCountsCalc = {
      lifeThreadening: deficienciesArray.filter(d => d.severity === 'Life-Threatening').length,
      severe: deficienciesArray.filter(d => d.severity === 'Severe').length,
      moderate: deficienciesArray.filter(d => d.severity === 'Moderate').length,
      low: deficienciesArray.filter(d => d.severity === 'Low').length,
    };
    const areaKey = inspectionData?.isOutsideInspection ? 'Outside' : (inspectionData?.location === 'Inside' ? 'Inside' : 'Units');

    return {
      reportId: inspectionId,
      version: '1.0',
      generatedAt: new Date().toISOString(),
      metadata: {
        inspectionNo: inspectionId,
        inspectionType: INSPECTION_TYPE,
        escortName: inspectorName,
        propertyAddress: property.address || '',
        propertyName: property.name || 'Property',
        propertyId: property._id || property.id || 'PROP-001',
        startDate: inspectionDate,
        startTime: '09:00 AM',
        endDate: inspectionDate,
        endTime: '05:00 PM',
        reportCreatedDate: inspectionDate,
        preliminaryScore: preliminaryScore,
        finalScore: finalScore,
        calculatedScore: calculatedScore,
        healthSafetyThreshold: 60,
        physicalConditionThreshold: 60,
        inspectorName,
        inspectorId: 'INS-001',
        buildingName: buildingName,
        inspectedUnits: selectedUnits.length > 0 ? selectedUnits : undefined,
      },
      inspectionData: [
        { type: 'Building' as const, propertyTotal: inspectionCounts.buildings, sampleSize: inspectionCounts.buildings, totalUnitsInspected: inspectionCounts.buildings },
        { type: 'Unit' as const, propertyTotal: inspectionCounts.units, sampleSize: inspectionCounts.sampleSize, totalUnitsInspected: inspectionCounts.unitsInspected },
      ],
      inspectionCounts,
      // Every building of the property has its block in the report.
      buildingNames,
      // The names the units were given, by building.
      unitNames: propertyUnitNames(property),
      areaChecklist,
      unitChecklist,
      occupancyInfo: {
        totalUnits: property.totalUnits || selectedUnits.length,
        occupiedUnits: property.totalUnits || selectedUnits.length,
        vacantUnits: 0,
        occupancyRate: 100,
      },
      summary: {
        lifeThreatening: defCountsCalc.lifeThreadening,
        severe: defCountsCalc.severe,
        moderate: defCountsCalc.moderate,
        low: defCountsCalc.low,
        total: deficienciesArray.length,
        byBuilding: { [buildingName]: deficienciesArray.length },
        byCategory: { [areaKey]: deficienciesArray.length },
        repeatDeficiencies: 0,
        newDeficiencies: deficienciesArray.length,
      },
      categoryBreakdown: [{
        category: areaKey,
        nspireSection: 'U-1',
        deficiencyCount: deficienciesArray.length,
        totalDeductions: deficienciesArray.reduce((sum: number, d: any) => sum + d.deductionPts, 0),
        lifeThreatening: defCountsCalc.lifeThreadening,
        severe: defCountsCalc.severe,
        moderate: defCountsCalc.moderate,
        low: defCountsCalc.low,
      }],
      deficiencies: deficienciesArray,
      generalComments: `${deficienciesArray.length} deficiencies analyzed with AI.`,
      generalCommentEntries: collectGeneralComments(commentFindings),
      certification: {
        certifiedBy: inspectorName,
        certificationDate: inspectionDate,
        certificationStatement: CERTIFICATE_STATEMENT,
      },
    };
  };

  const handleExportPDF = async () => {
    setExportingPDF(true);
    try {
      const reportData = await buildReportData();
      const result = await enhancedNspirePDFService.generateEnhancedPDF(reportData, {
        includeImages: true,
        imageQuality: 'high',
        colorCodingSeverity: true,
        includeSummaryPage: true,
        includeDetailedDeficiencies: true,
        includeCertification: true,
        pageSize: 'letter',
        orientation: 'portrait',
      });

      if (Platform.OS !== 'web' && await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(result.uri, {
          mimeType: 'application/pdf',
          dialogTitle: 'NSPIRE Inspection Report',
          UTI: 'com.adobe.pdf',
        });
      }

      const successTitle = Platform.OS === 'web' ? 'Report Ready' : 'PDF Downloaded';
      const successMsg = Platform.OS === 'web'
        ? "Report opened in a new tab. Use your browser's print dialog to save as PDF."
        : 'Report downloaded successfully!';
      Alert.alert(successTitle, successMsg, [
        { text: 'Close', style: 'cancel' },
        { text: 'Go to Dashboard', onPress: () => navigation.reset({ index: 0, routes: [{ name: 'Dashboard' as never }] }) },
      ], { cancelable: true });
    } catch (error: any) {
      Alert.alert('Error', `Failed to generate PDF: ${error.message || 'Unknown error'}`);
    } finally {
      setExportingPDF(false);
    }
  };

  const handleExportHTML = async () => {
    setExportingHTML(true);
    try {
      const reportData = await buildReportData();
      const htmlContent = enhancedNspirePDFService.generateEnhancedHTMLPreview(reportData, {
        includeImages: true,
        imageQuality: 'high',
        colorCodingSeverity: true,
        includeSummaryPage: true,
        includeDetailedDeficiencies: true,
        includeCertification: true,
        pageSize: 'letter',
        orientation: 'portrait',
      });

      if (Platform.OS === 'web') {
        // On web: open in a new tab
        const win = (window as any).open('', '_blank') as Window | null;
        if (win) {
          win.document.write(htmlContent);
          win.document.close();
        } else {
          const blob = new Blob([htmlContent], { type: 'text/html' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `NSPIRE-Report-${reportData.metadata.inspectionNo}.html`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        Alert.alert('HTML Report Ready', 'Report opened in a new browser tab.');
      } else {
        // On native: save to a temp file and share
        const fileName = `NSPIRE-Report-${reportData.metadata.inspectionNo || Date.now()}.html`;
        const filePath = (FileSystem.cacheDirectory || '') + fileName;
        await FileSystem.writeAsStringAsync(filePath, htmlContent, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(filePath, {
            mimeType: 'text/html',
            dialogTitle: 'NSPIRE Inspection Report (HTML)',
            UTI: 'public.html',
          });
        }
        Alert.alert('HTML Exported', 'HTML report file shared successfully!', [
          { text: 'Close', style: 'cancel' },
          { text: 'Go to Dashboard', onPress: () => navigation.reset({ index: 0, routes: [{ name: 'Dashboard' as never }] }) },
        ], { cancelable: true });
      }
    } catch (error: any) {
      Alert.alert('Error', `Failed to generate HTML: ${error.message || 'Unknown error'}`);
    } finally {
      setExportingHTML(false);
    }
  };

  const handleExportExcel = async () => {
    setExportingExcel(true);
    try {
      const reportData = await buildReportData();
      const result = await exportNspireExcel(reportData, `NSPIRE-Report-${inspectionId}.xlsx`);
      if (!result.success) throw new Error(result.error);

      if (Platform.OS === 'web') {
        Alert.alert('Excel Report Ready', 'Report downloaded successfully.');
      } else {
        const message = result.savedTo
          ? `Saved to the "${result.savedTo}" folder on this device.`
          : 'Excel report shared successfully!';
        Alert.alert('Excel Exported', message, [
          { text: 'Close', style: 'cancel' },
          { text: 'Go to Dashboard', onPress: () => navigation.reset({ index: 0, routes: [{ name: 'Dashboard' as never }] }) },
        ], { cancelable: true });
      }
    } catch (error: any) {
      Alert.alert('Error', `Failed to generate Excel: ${error.message || 'Unknown error'}`);
    } finally {
      setExportingExcel(false);
    }
  };

  // Keep refs in sync with the latest function versions on every render.
  exportFnRefs.current.pdf = handleExportPDF;
  exportFnRefs.current.html = handleExportHTML;
  exportFnRefs.current.excel = handleExportExcel;

  return (
    <SafeAreaView style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={handleBackToProperty}
          style={styles.backButton}
        >
          <Ionicons name="arrow-back" size={24} color="#1A1A1A" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Inspection Report</Text>
        <View style={styles.headerRight} />
      </View>

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {/* Web /dashboard/inspection/summary parity */}
        <View style={styles.reportCard}>
          <Text style={styles.reportTitle}>NSPIRE.Ai REPORT PROGRESS</Text>
          <Text style={styles.propertyName}>{property.name || 'Golden Town'}</Text>
          <Text style={styles.propertyAddress}>{property.address}</Text>
          <Text style={styles.inspectionInfo}>
            Inspection #{inspectionId} | {inspectionDate}
          </Text>

          {/* Web summary header parity: the access pill, then View Report,
              Share Report and, while the report is locked, Unlock Report $1 --
              the names and order the client asked for. Viewing and sharing
              never depended on the lock, so they stay up while it is checked. */}
          <View style={styles.reportActions}>
            {checkingUnlock ? (
              <View style={[styles.accessPill, styles.accessPillChecking]}>
                <Text style={[styles.accessPillText, { color: '#4B5563' }]}>Checking report access...</Text>
              </View>
            ) : isReportUnlocked ? (
              <View style={[styles.accessPill, styles.accessPillUnlocked]}>
                <Ionicons name="lock-open" size={12} color="#166534" />
                <Text style={[styles.accessPillText, { color: '#166534' }]}>Full Report Unlocked</Text>
              </View>
            ) : (
              <View style={[styles.accessPill, styles.accessPillLocked]}>
                <Ionicons name="lock-closed" size={12} color="#92400E" />
                <Text style={[styles.accessPillText, { color: '#92400E' }]}>Full Report Locked</Text>
              </View>
            )}
            <TouchableOpacity style={[styles.reportAction, styles.reportActionView]} onPress={handlePreviewReport}>
              <Ionicons name="document-text-outline" size={14} color="#FFFFFF" />
              <Text style={styles.reportActionText}>View Report</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.reportAction, styles.reportActionShare]}
              onPress={() => setShowFreeEmailBox(open => !open)}
            >
              <Ionicons name="mail-outline" size={14} color="#FFFFFF" />
              <Text style={styles.reportActionText}>Share Report</Text>
            </TouchableOpacity>
            {!isReportUnlocked && (
              <TouchableOpacity
                style={[styles.reportAction, styles.reportActionUnlock]}
                onPress={() => gateExport('pdf', handleExportPDF)}
              >
                <Ionicons name="lock-closed-outline" size={14} color="#FFFFFF" />
                <Text style={styles.reportActionText}>Unlock Report $1</Text>
              </TouchableOpacity>
            )}
          </View>

          {showFreeEmailBox && (
            <>
              <TextInput
                style={styles.freeEmailInput}
                placeholder="you@example.com"
                placeholderTextColor="#9CA3AF"
                value={freeEmail}
                onChangeText={setFreeEmail}
                editable={!sendingFreeReport}
                autoCapitalize="none"
                keyboardType="email-address"
              />
              <View style={styles.freeEmailRow}>
                <TouchableOpacity
                  style={styles.freeEmailSend}
                  onPress={handleSendFreeReport}
                  disabled={sendingFreeReport}
                >
                  <Text style={styles.freeEmailSendText}>
                    {sendingFreeReport ? 'Sending...' : 'Send PDF + Excel'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.freeEmailCancel} onPress={() => setShowFreeEmailBox(false)}>
                  <Text style={styles.freeEmailCancelText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </>
          )}

          <TouchableOpacity
            style={[styles.hudPill, styles.hudPillOrange, styles.hudPillWide]}
            onPress={handleContinueInspection}
          >
            <Ionicons name="chevron-back" size={14} color="#FFFFFF" />
            <Text style={[styles.hudPillText, { fontWeight: '700' }]}>CONTINUE INSPECTION</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.hudCard}>
          <Text style={styles.hudHeading}>INSPECTION DATA</Text>
          <View style={styles.hudHeadingRule} />
          {/* The same four counts the report prints. */}
          {[0, 2].map((first) => (
            <View key={COUNT_COLUMNS[first]} style={styles.dataBlock}>
              <View style={styles.dataBlockRow}>
                {[first, first + 1].map((column) => (
                  <View key={COUNT_COLUMNS[column]} style={styles.dataBlockCell}>
                    <Text style={styles.dataBlockLabel}>{COUNT_COLUMNS[column]}</Text>
                    <Text style={styles.dataBlockValue}>
                      {String([
                        inspectionCounts.buildings,
                        inspectionCounts.units,
                        inspectionCounts.sampleSize,
                        inspectionCounts.unitsInspected,
                      ][column])}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ))}
        </View>

        {/* Score Card: 100 to begin with, the points lost, and what is left. */}
        <View style={styles.scoreCard}>
          <View style={styles.scoreSection}>
            <Text style={styles.scoreLabel}>PRELIMINARY SCORE</Text>
            <Text style={styles.scoreValue}>{formatPoints(preliminaryScore)}</Text>
            <Text style={styles.scoreLabel}>OUTSIDE 25 + INSIDE 25 + UNITS 50</Text>
          </View>

          <View style={styles.scoreDivider} />

          <View style={styles.scoreSection}>
            <Text style={styles.scoreLabel}>CALCULATED SCORE</Text>
            <Text style={[styles.scoreValue, styles.pointsLostValue]}>{formatPoints(calculatedScore)}</Text>
            <Text style={styles.scoreLabel}>POINTS LOST</Text>
          </View>

          <View style={styles.scoreDivider} />

          <View style={styles.scoreSection}>
            <Text style={styles.scoreLabel}>FINAL SCORE</Text>
            <Text style={styles.scoreFinal}>{formatPoints(finalScore)}</Text>
            <View style={styles.passingBadge}>
              <Ionicons name="checkmark" size={16} color="#FFFFFF" />
              <Text style={styles.passingText}>{isPassing ? 'Passing' : 'Failing'}</Text>
            </View>
          </View>
        </View>

        <View style={styles.hudCard}>
          <Text style={styles.hudHeading}>PROPERTY INFORMATION</Text>
          <View style={styles.hudHeadingRule} />
          {[
            ['Property Name', property.name || '-'],
            ['Address', property.address || '-'],
            ['Property ID', String(property.id || '-')],
            ['Inspector', 'Inspector'],
          ].map(([label, value]) => (
            <View key={label as string} style={styles.hudInfoRow}>
              <Text style={styles.hudInfoLabel}>{label as string}</Text>
              <Text style={styles.hudInfoValue}>{value as string}</Text>
            </View>
          ))}
        </View>

        <View style={styles.hudFooterRow}>
          <TouchableOpacity style={styles.hudFooterPrimary} onPress={handleBackToProperty}>
            <Text style={styles.hudFooterPrimaryText}>BACK TO INSPECTION</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.hudFooterSecondary}
            onPress={() => navigation.navigate('MyInspections' as never)}
          >
            <Text style={styles.hudFooterSecondaryText}>MY INSPECTIONS</Text>
          </TouchableOpacity>
        </View>

        {/* Tabs */}
        <View style={styles.tabsContainer}>
          <TouchableOpacity
            style={[styles.tab, activeTab === 'summary' && styles.tabActive]}
            onPress={() => setActiveTab('summary')}
          >
            <Text style={[styles.tabText, activeTab === 'summary' && styles.tabTextActive]}>
              Summary
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.tab, activeTab === 'deficiencies' && styles.tabActive]}
            onPress={() => setActiveTab('deficiencies')}
          >
            <Text style={[styles.tabText, activeTab === 'deficiencies' && styles.tabTextActive]}>
              Deficiencies
            </Text>
          </TouchableOpacity>
        </View>

        {/* Content based on active tab */}
        {activeTab === 'summary' ? (
          <View style={styles.summaryCard}>
            <Text style={styles.summaryTitle}>PROPERTY-WIDE DEFICIENCY SUMMARY</Text>

            <View style={styles.deficiencyGrid}>
              <View style={styles.deficiencyItem}>
                <View style={[styles.deficiencyBar, styles.lifeThreateningBar]} />
                <Text style={styles.deficiencyCount}>{deficiencyCounts.lifeThreadening}</Text>
                <Text style={styles.deficiencyLabel}>Life-Threatening</Text>
              </View>

              <View style={styles.deficiencyItem}>
                <View style={[styles.deficiencyBar, styles.severeBar]} />
                <Text style={styles.deficiencyCount}>{deficiencyCounts.severe}</Text>
                <Text style={styles.deficiencyLabel}>Severe</Text>
              </View>

              <View style={styles.deficiencyItem}>
                <View style={[styles.deficiencyBar, styles.moderateBar]} />
                <Text style={styles.deficiencyCount}>{deficiencyCounts.moderate}</Text>
                <Text style={styles.deficiencyLabel}>Moderate</Text>
              </View>

              <View style={styles.deficiencyItem}>
                <View style={[styles.deficiencyBar, styles.lowBar]} />
                <Text style={styles.deficiencyCount}>{deficiencyCounts.low}</Text>
                <Text style={styles.deficiencyLabel}>Low</Text>
              </View>

              <View style={styles.deficiencyItem}>
                <View style={[styles.deficiencyBar, styles.totalBar]} />
                <Text style={[styles.deficiencyCount, styles.totalCount]}>{totalDeficiencies}</Text>
                <Text style={[styles.deficiencyLabel, styles.totalLabel]}>Total</Text>
              </View>
            </View>

            {/* Repeat vs new (web parity) */}
            <View style={styles.repeatNewRow}>
              <View style={[styles.repeatNewTile, styles.repeatTile]}>
                <Text style={[styles.repeatNewCount, styles.repeatText]}>{deficiencyCounts.repeat}</Text>
                <Text style={[styles.repeatNewLabel, styles.repeatText]}>Repeat Deficiencies</Text>
              </View>
              <View style={[styles.repeatNewTile, styles.newTile]}>
                <Text style={[styles.repeatNewCount, styles.newText]}>
                  {totalDeficiencies - deficiencyCounts.repeat}
                </Text>
                <Text style={[styles.repeatNewLabel, styles.newText]}>New Deficiencies</Text>
              </View>
            </View>

            {/* Inspection Details */}
            <View style={styles.detailsSection}>
              <Text style={styles.detailsTitle}>Inspection Details</Text>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Building:</Text>
                <Text style={styles.detailValue}>{buildingId}</Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Property Total:</Text>
                <Text style={styles.detailValue}>{property?.units ?? '-'}</Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Sample Size:</Text>
                <Text style={styles.detailValue}>
                  {property?.calculatedUnits ?? selectedUnits.length}
                </Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Units Inspected:</Text>
                <Text style={styles.detailValue}>{unitsInspected}</Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Inspector:</Text>
                <Text style={styles.detailValue}>Current User</Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Date:</Text>
                <Text style={styles.detailValue}>{inspectionDate}</Text>
              </View>
            </View>
          </View>
        ) : (
          <View style={styles.deficienciesCard}>
            <Text style={styles.deficienciesTitle}>Recorded Deficiencies</Text>
            {checklistRows.map(({ key, building, label, result }) => (
              <Text key={key} style={styles.checklistRow}>
                {building} · <Text style={styles.detailValue}>{label}</Text> — {unitChecklistLabel(result)}
              </Text>
            ))}

            {deficiencyItems.length > 0 ? (
              deficiencyItems.map((defItem: any, index: number) => (
                <View key={index} style={[styles.deficiencyDetailCard, index > 0 && { marginTop: 16 }]}>
                  {(() => {
                    const deficiency = defItem?.deficiency || {};
                    const severity = deficiency.aiSeverity || deficiency.severity || 'Moderate';
                    return (
                      <>
                        <View style={styles.deficiencyHeader}>
                          <Text style={styles.deficiencyItemName}>{defItem.itemName || inspectionData?.itemName}</Text>
                          <View style={[
                            styles.severityBadge,
                            severity === 'Life-Threatening' && styles.lifethreateningBadge,
                            severity === 'Severe' && styles.severeBadge,
                            severity === 'Moderate' && styles.moderateBadge,
                            severity === 'Low' && styles.lowBadge,
                          ]}>
                            <Text style={styles.severityText}>{severity}</Text>
                          </View>
                        </View>

                        <Text style={styles.deficiencyName}>{deficiency.name || 'Deficiency'}</Text>
                        <Text style={styles.deficiencyDescription}>{deficiency.detail || 'No details available'}</Text>

                        {deficiency.aiAnalysis && (
                          <View style={styles.aiAnalysisSection}>
                            <Text style={styles.aiAnalysisLabel}>AI Analysis:</Text>
                            <Text style={styles.aiAnalysisText}>{deficiency.aiAnalysis}</Text>
                          </View>
                        )}

                        <View style={styles.deficiencyMeta}>
                          <View style={styles.metaItem}>
                            <Ionicons name="time-outline" size={16} color="#666666" />
                            <Text style={styles.metaText}>Repair by: {deficiency.repairBy || '-'}</Text>
                          </View>
                          <View style={styles.metaItem}>
                            <Ionicons name="location-outline" size={16} color="#666666" />
                            <Text style={styles.metaText}>{defItem.location}</Text>
                          </View>
                        </View>

                        {defItem.imageUrl && (
                          <View style={styles.imagesInfo}>
                            <Ionicons name="images-outline" size={16} color="#0E7490" />
                            <Text style={styles.imagesText}>Photo attached</Text>
                          </View>
                        )}
                      </>
                    );
                  })()}
                </View>
              ))
            ) : (
              <View style={styles.noDeficienciesContainer}>
                {checklistRows.some(row => row.result.od > 0) ? (
                  <Text style={styles.noDeficienciesText}>OD marked on checklist. No detailed findings recorded.</Text>
                ) : (
                  <>
                    <Ionicons name="checkmark-circle-outline" size={48} color="#10B981" />
                    <Text style={styles.noDeficienciesText}>No deficiencies recorded</Text>
                  </>
                )}
              </View>
            )}
          </View>
        )}

        {/* Web parity (summary page, General Comments): the inspector's notes
            and their pictures. Observations, not deficiencies, so they are
            listed here and not among the deficiencies above. */}
        {generalComments.length > 0 && (
          <View style={styles.generalCommentsCard}>
            <Text style={styles.generalCommentsTitle}>General Comments</Text>
            {generalComments.map((entry, index) => (
              <View key={index} style={[styles.generalComment, index > 0 && styles.generalCommentDivider]}>
                <Text style={styles.generalCommentWhere}>{generalCommentHeading(entry).toUpperCase()}</Text>
                {!!entry.note && <Text style={styles.generalCommentNote}>{entry.note}</Text>}
                {entry.photos.length > 0 && (
                  <View style={styles.generalCommentPhotos}>
                    {entry.photos.map((photo, photoIndex) => (
                      <Image key={photoIndex} source={{ uri: photo }} style={styles.generalCommentPhoto} />
                    ))}
                  </View>
                )}
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      {/* Preview Report Modal */}
      <Modal
        visible={previewModalVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setPreviewModalVisible(false)}
      >
        <SafeAreaView style={styles.previewModalContainer}>
          {/* Modal Header */}
          <View style={styles.previewModalHeader}>
            <View style={styles.previewModalTitleContainer}>
              <Text style={styles.previewModalTitle}>Report PDF Preview</Text>
              <Text style={styles.previewModalSubtitle}>{property.name || 'Property'}</Text>
            </View>
            <TouchableOpacity
              style={styles.previewModalCloseButton}
              onPress={() => setPreviewModalVisible(false)}
            >
              <Ionicons name="close" size={24} color="#374151" />
            </TouchableOpacity>
          </View>

          {/* Modal Content */}
          <View style={styles.previewModalContent}>
            {!previewHtml ? (
              <View style={styles.previewLoadingContainer}>
                <ActivityIndicator size="large" color="#0E7490" />
                <Text style={styles.previewLoadingText}>Preparing preview...</Text>
              </View>
            ) : <WebView
              source={{ html: previewHtml }}
              style={styles.previewWebView}
              scalesPageToFit={true}
              showsVerticalScrollIndicator={true}
              showsHorizontalScrollIndicator={false}
              startInLoadingState={true}
              renderLoading={() => (
                <View style={styles.previewLoadingContainer}>
                  <ActivityIndicator size="large" color="#0E7490" />
                  <Text style={styles.previewLoadingText}>Loading preview...</Text>
                </View>
              )}
              onError={(syntheticEvent: any) => {
                const { nativeEvent } = syntheticEvent;
                console.error('WebView error:', nativeEvent);
              }}
              javaScriptEnabled={false}
              domStorageEnabled={false}
              cacheEnabled={false}
              originWhitelist={['*']}
              scrollEnabled={true}
              bounces={true}
            />}
          </View>

          {/* Modal Footer */}
          <View style={styles.previewModalFooter}>
            <TouchableOpacity
              style={styles.previewModalSecondaryButton}
              onPress={() => setPreviewModalVisible(false)}
            >
              <Ionicons name="close-outline" size={18} color="#374151" />
              <Text style={styles.previewModalSecondaryButtonText}>Close</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.previewModalPrimaryButton}
              onPress={() => {
                setPreviewModalVisible(false);
                handleExportPDF();
              }}
            >
              <Ionicons name="download-outline" size={18} color="#FFFFFF" />
              <Text style={styles.previewModalPrimaryButtonText}>Export PDF</Text>
            </TouchableOpacity>
          </View>
        </SafeAreaView>
      </Modal>

      {/* ── Payment Modal ─────────────────────────────────────── */}
      <Modal
        visible={paymentModalVisible}
        animationType="slide"
        transparent={true}
        onRequestClose={() => { if (!paymentBusy) setPaymentModalVisible(false); }}
      >
        <View style={styles.paymentOverlay}>
          <View style={styles.paymentModal}>
            {/* Close */}
            <TouchableOpacity
              style={styles.paymentCloseButton}
              onPress={() => { if (!paymentBusy) setPaymentModalVisible(false); }}
              disabled={paymentBusy}
            >
              <Ionicons name="close" size={24} color="#374151" />
            </TouchableOpacity>

            {/* Body scrolls: the card + email-link options overflow a small screen. */}
            <ScrollView contentContainerStyle={styles.paymentModalContent} showsVerticalScrollIndicator={false}>

            {/* Payment Provider Badge */}
            <View style={styles.paymentProviderBadge}>
              <Ionicons name="card" size={22} color="#FFFFFF" />
              <Text style={styles.paymentProviderBadgeText}>Stripe</Text>
            </View>

            {/* Icon */}
            <View style={styles.paymentIconContainer}>
              <Ionicons name="document-text" size={48} color="#0E7490" />
            </View>

            <Text style={styles.paymentTitle}>Unlock Full Report</Text>
            <Text style={styles.paymentDescription}>
              Purchase access to generate and export the complete inspection report for this property, including all deficiencies, scores, and detailed analysis.
            </Text>

            {/* Price */}
            <View style={styles.paymentPriceContainer}>
              <Text style={styles.paymentPriceLabel}>One-time payment (unlocks ALL reports)</Text>
              <Text style={styles.paymentPriceSub}>The amount is shown on the secure Stripe checkout page.</Text>
            </View>

            {/* Features */}
            <View style={styles.paymentFeatures}>
              {[
                'Full PDF, HTML & Excel export',
                'All deficiencies & images included',
                'Complete scoring breakdown',
                'Certification & compliance details',
                'Access ALL future inspection reports',
              ].map((feature, idx) => (
                <View key={idx} style={styles.paymentFeatureRow}>
                  <Ionicons name="checkmark-circle" size={20} color="#10B981" />
                  <Text style={styles.paymentFeatureText}>{feature}</Text>
                </View>
              ))}
            </View>

            {/* Email-only checkout: the link is mailed, paid anywhere, and the
                poll below unlocks the report without the user coming back. */}
            {payment.sentTo ? (
              <View style={styles.paymentSentBox}>
                <Ionicons name="mail-open-outline" size={28} color="#0E7490" />
                <Text style={styles.paymentSentTitle}>Payment link sent</Text>
                <Text style={styles.paymentSentText}>
                  We emailed the secure Stripe checkout link to {payment.sentTo}. Pay from that
                  email — this screen unlocks and your download starts automatically.
                </Text>
                <View style={styles.paymentWaitingRow}>
                  <ActivityIndicator size="small" color="#0E7490" />
                  <Text style={styles.paymentWaitingText}>Waiting for payment…</Text>
                </View>
                <TouchableOpacity onPress={() => { void payment.checkNow(); }} disabled={payment.checking}>
                  <Text style={styles.paymentSentLink}>
                    {payment.checking ? 'Checking…' : 'Already paid? Check now'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={payment.reset} disabled={payment.checking}>
                  <Text style={styles.paymentSentLinkMuted}>Send to a different email</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <Text style={styles.paymentShareLabel}>
                  Email the payment link to whoever is paying
                </Text>
                <TextInput
                  style={styles.paymentShareInput}
                  placeholder="name@company.com"
                  placeholderTextColor="#9CA3AF"
                  value={payment.email}
                  onChangeText={payment.setEmail}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!paymentBusy}
                  accessibilityLabel="Email address for the payment link"
                />
                <TouchableOpacity
                  style={[styles.paymentBuyButton, paymentBusy && styles.paymentBuyButtonDisabled]}
                  onPress={handleSendPaymentLink}
                  disabled={paymentBusy}
                  accessibilityLabel="Send payment link"
                >
                  {payment.sending ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <>
                      <Ionicons name="mail-outline" size={20} color="#FFFFFF" />
                      <Text style={styles.paymentBuyButtonText}>Send Payment Link</Text>
                    </>
                  )}
                </TouchableOpacity>
                <Text style={styles.paymentSecureText}>
                  🔒 Secure payment via Stripe
                </Text>
              </>
            )}

            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  // --- Web /dashboard/inspection/summary parity ---
  hudButtonRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  hudPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  hudPillWide: { marginTop: 10, alignSelf: 'flex-start' },
  hudPillTeal: { backgroundColor: '#006795' },
  hudPillGreen: { backgroundColor: '#0E8A5F' },
  hudPillOrange: { backgroundColor: '#F59E0B' },
  hudPillText: { color: '#FFFFFF', fontSize: 14, fontWeight: '500' },
  // Web summary header parity: an access pill, then the report actions.
  reportActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 },
  accessPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  accessPillLocked: { backgroundColor: '#FFFBEB', borderColor: '#FCD34D' },
  accessPillUnlocked: { backgroundColor: '#F0FDF4', borderColor: '#86EFAC' },
  accessPillChecking: { backgroundColor: '#F9FAFB', borderColor: '#E5E7EB' },
  accessPillText: { fontSize: 12, fontWeight: '700' },
  reportAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 8,
    paddingVertical: 9,
    paddingHorizontal: 14,
  },
  reportActionView: { backgroundColor: '#059669' },
  reportActionShare: { backgroundColor: '#F84B5F' },
  reportActionUnlock: { backgroundColor: '#006795' },
  reportActionText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  freeEmailInput: {
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    color: '#111827',
    marginTop: 8,
  },
  freeEmailRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  freeEmailSend: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: '#006795',
    borderRadius: 10,
    paddingVertical: 12,
  },
  freeEmailSendText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  freeEmailCancel: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  freeEmailCancelText: { color: '#B45309', fontSize: 12, fontWeight: '700' },
  hudCard: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 16, marginBottom: 12 },
  hudHeading: { fontSize: 18, fontWeight: '700', color: '#006795' },
  hudHeadingRule: { height: 2, backgroundColor: '#006795', marginTop: 8, marginBottom: 14 },
  dataBlock: { backgroundColor: '#F9FAFB', borderRadius: 10, padding: 12, marginBottom: 10 },
  dataBlockTitle: { fontSize: 16, fontWeight: '700', color: '#006795', marginBottom: 8 },
  dataBlockRow: { flexDirection: 'row' },
  dataBlockCell: { flex: 1 },
  dataBlockLabel: { fontSize: 11, color: '#6B7280', marginBottom: 2 },
  dataBlockValue: { fontSize: 15, fontWeight: '700', color: '#111827' },
  hudInfoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 8,
  },
  hudInfoLabel: { fontSize: 15, color: '#4B5563' },
  hudInfoValue: { fontSize: 15, fontWeight: '600', color: '#111827', flexShrink: 1, textAlign: 'right' },
  hudFooterRow: { flexDirection: 'row', gap: 10, marginTop: 4, marginBottom: 20 },
  hudFooterPrimary: {
    flex: 1,
    backgroundColor: '#F59E0B',
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: 'center',
  },
  hudFooterPrimaryText: { color: '#FFFFFF', fontSize: 14, fontWeight: '900' },
  hudFooterSecondary: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: 'center',
  },
  hudFooterSecondaryText: { color: '#4B5563', fontSize: 14, fontWeight: '900' },
  pointsLostValue: { color: '#FCA5A5' },

  totalBar: { backgroundColor: '#16A34A' },
  totalCount: { color: '#16A34A' },
  totalLabel: { color: '#16A34A' },
  repeatNewRow: { flexDirection: 'row', gap: 12, marginTop: 14 },
  repeatNewTile: { flex: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  repeatTile: { backgroundColor: '#FFFBEB' },
  newTile: { backgroundColor: '#EFF6FF' },
  repeatNewCount: { fontSize: 22, fontWeight: '800' },
  repeatNewLabel: { fontSize: 11, fontWeight: '700', marginTop: 2 },
  repeatText: { color: '#B45309' },
  newText: { color: '#1D4ED8' },
  container: {
    flex: 1,
    backgroundColor: '#E8F4FD',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E5E5',
  },
  backButton: {
    padding: 4,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#1A1A1A',
  },
  headerRight: {
    width: 32,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  reportCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 24,
    marginBottom: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  reportTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#0E7490',
    marginBottom: 16,
  },
  propertyName: {
    fontSize: 18,
    fontWeight: '600',
    color: '#1A1A1A',
    marginBottom: 4,
  },
  propertyAddress: {
    fontSize: 14,
    color: '#666666',
    marginBottom: 8,
  },
  inspectionInfo: {
    fontSize: 13,
    color: '#999999',
    marginBottom: 16,
  },
  exportButton: {
    backgroundColor: '#0E7490',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  exportButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  htmlButton: {
    borderWidth: 2,
    borderColor: '#0E7490',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 10,
  },
  htmlButtonText: {
    color: '#0E7490',
    fontSize: 16,
    fontWeight: '700',
  },
  excelButton: {
    borderWidth: 2,
    borderColor: '#217346',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 10,
  },
  excelButtonText: {
    color: '#217346',
    fontSize: 16,
    fontWeight: '700',
  },
  scoreCard: {
    backgroundColor: '#0E7490',
    borderRadius: 16,
    padding: 24,
    marginBottom: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 3,
  },
  scoreSection: {
    alignItems: 'center',
    paddingVertical: 12,
  },
  scoreLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#FFFFFF',
    opacity: 0.9,
    marginBottom: 8,
    letterSpacing: 0.5,
  },
  scoreValue: {
    fontSize: 48,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  scoreFinal: {
    fontSize: 56,
    fontWeight: 'bold',
    color: '#FFFFFF',
    marginBottom: 8,
  },
  scoreDivider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.3)',
    marginVertical: 8,
  },
  passingBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    gap: 4,
  },
  passingText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  tabsContainer: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 4,
    marginBottom: 16,
  },
  tab: {
    flex: 1,
    paddingVertical: 12,
    alignItems: 'center',
    borderRadius: 8,
  },
  tabActive: {
    backgroundColor: '#0E7490',
  },
  tabText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#666666',
  },
  tabTextActive: {
    color: '#FFFFFF',
  },
  summaryCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  summaryTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0E7490',
    marginBottom: 20,
  },
  deficiencyGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 24,
  },
  deficiencyItem: {
    alignItems: 'center',
    flex: 1,
  },
  deficiencyBar: {
    width: 4,
    height: 60,
    borderRadius: 2,
    marginBottom: 12,
  },
  lifeThreateningBar: {
    backgroundColor: '#DC2626',
  },
  severeBar: {
    backgroundColor: '#F97316',
  },
  moderateBar: {
    backgroundColor: '#EAB308',
  },
  lowBar: {
    backgroundColor: '#84CC16',
  },
  deficiencyCount: {
    fontSize: 32,
    fontWeight: 'bold',
    color: '#1A1A1A',
    marginBottom: 4,
  },
  deficiencyLabel: {
    fontSize: 11,
    color: '#666666',
    textAlign: 'center',
  },
  detailsSection: {
    borderTopWidth: 1,
    borderTopColor: '#E5E5E5',
    paddingTop: 20,
  },
  detailsTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1A1A1A',
    marginBottom: 16,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  detailLabel: {
    fontSize: 14,
    color: '#666666',
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '600',
    color: '#1A1A1A',
  },
  deficienciesCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  checklistRow: {
    color: '#1A1A1A',
    fontSize: 14,
    marginBottom: 8,
  },
  deficienciesTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0E7490',
    marginBottom: 16,
  },
  deficiencyDetailCard: {
    backgroundColor: '#F5F7FA',
    borderRadius: 12,
    padding: 16,
  },
  deficiencyHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 12,
  },
  deficiencyItemName: {
    fontSize: 12,
    fontWeight: '600',
    color: '#999999',
    textTransform: 'uppercase',
    flex: 1,
    flexShrink: 1,
    marginRight: 8,
  },
  severityBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    flexShrink: 0,
  },
  lifethreateningBadge: {
    backgroundColor: '#DC2626',
  },
  severeBadge: {
    backgroundColor: '#F97316',
  },
  moderateBadge: {
    backgroundColor: '#EAB308',
  },
  lowBadge: {
    backgroundColor: '#84CC16',
  },
  severityText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  deficiencyName: {
    fontSize: 15,
    fontWeight: '600',
    color: '#1A1A1A',
    marginBottom: 8,
  },
  deficiencyDescription: {
    fontSize: 13,
    color: '#666666',
    lineHeight: 20,
    marginBottom: 12,
  },
  deficiencyMeta: {
    gap: 8,
    marginBottom: 12,
  },
  metaItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  metaText: {
    fontSize: 13,
    color: '#666666',
  },
  imagesInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#E5E5E5',
  },
  imagesText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0E7490',
  },
  aiAnalysisSection: {
    backgroundColor: '#F0F9FF',
    borderRadius: 8,
    padding: 12,
    marginTop: 12,
    marginBottom: 12,
    borderLeftWidth: 3,
    borderLeftColor: '#0E7490',
  },
  aiAnalysisLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0E7490',
    marginBottom: 6,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  aiAnalysisText: {
    fontSize: 13,
    color: '#1A1A1A',
    lineHeight: 20,
  },
  generalCommentsCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 20,
    marginTop: 16,
    borderLeftWidth: 4,
    borderLeftColor: '#006795',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  generalCommentsTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#006795',
    marginBottom: 8,
  },
  generalComment: {
    paddingVertical: 10,
  },
  generalCommentDivider: {
    borderTopWidth: 1,
    borderTopColor: '#F3F4F6',
  },
  generalCommentWhere: {
    fontSize: 12,
    fontWeight: '800',
    color: '#374151',
  },
  generalCommentNote: {
    fontSize: 14,
    color: '#374151',
    marginTop: 4,
  },
  generalCommentPhotos: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 8,
  },
  generalCommentPhoto: {
    width: 80,
    height: 80,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    marginRight: 8,
    marginBottom: 8,
  },
  noDeficienciesContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
  },
  noDeficienciesText: {
    fontSize: 16,
    color: '#666666',
    marginTop: 12,
  },
  previewButton: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 12,
    borderWidth: 2,
    borderColor: '#0E7490',
  },
  previewButtonText: {
    color: '#0E7490',
    fontSize: 16,
    fontWeight: '700',
  },
  continueButton: {
    backgroundColor: '#16A34A',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 12,
  },
  continueButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  // Preview Modal Styles
  previewModalContainer: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  previewModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#E5E7EB',
    backgroundColor: '#F9FAFB',
  },
  previewModalTitleContainer: {
    flex: 1,
  },
  previewModalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#1F2937',
  },
  previewModalSubtitle: {
    fontSize: 14,
    color: '#6B7280',
    marginTop: 2,
  },
  previewModalCloseButton: {
    padding: 8,
    borderRadius: 8,
    backgroundColor: '#F3F4F6',
  },
  previewModalContent: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  previewWebView: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  previewLoadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
  },
  previewLoadingText: {
    marginTop: 12,
    fontSize: 16,
    color: '#6B7280',
  },
  previewModalFooter: {
    flexDirection: 'row',
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderTopWidth: 1,
    borderTopColor: '#E5E7EB',
    backgroundColor: '#F9FAFB',
    gap: 12,
  },
  previewModalSecondaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
    backgroundColor: '#F3F4F6',
    borderRadius: 8,
    gap: 8,
  },
  previewModalSecondaryButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#374151',
  },
  previewModalPrimaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
    backgroundColor: '#0E7490',
    borderRadius: 8,
    gap: 8,
  },
  previewModalPrimaryButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  // ── Payment Modal Styles ────────────────────────────────────────
  paymentOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end',
  },
  paymentModal: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    maxHeight: '90%',
  },
  paymentModalContent: {
    padding: 24,
    paddingBottom: 40,
    alignItems: 'center',
  },
  paymentShareLabel: {
    width: '100%',
    fontSize: 13,
    fontWeight: '600',
    color: '#374151',
    marginTop: 12,
    marginBottom: 8,
  },
  paymentShareInput: {
    width: '100%',
    borderWidth: 1,
    borderColor: '#E5E7EB',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    color: '#1A1A1A',
    backgroundColor: '#F9FAFB',
    marginBottom: 12,
  },
  paymentSentBox: {
    width: '100%',
    alignItems: 'center',
    backgroundColor: '#F0F9FF',
    borderRadius: 16,
    padding: 20,
    marginTop: 12,
  },
  paymentSentTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0E7490',
    marginTop: 8,
  },
  paymentSentText: {
    fontSize: 13,
    color: '#374151',
    textAlign: 'center',
    lineHeight: 19,
    marginTop: 6,
  },
  paymentWaitingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
  },
  paymentWaitingText: {
    fontSize: 13,
    color: '#0E7490',
    fontWeight: '600',
  },
  paymentSentLink: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0E7490',
    marginTop: 14,
  },
  paymentSentLinkMuted: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 10,
  },
  paymentCloseButton: {
    position: 'absolute',
    top: 16,
    right: 16,
    padding: 8,
    borderRadius: 8,
    backgroundColor: '#F3F4F6',
    zIndex: 10,
  },
  paymentProviderBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1A1A1A',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    marginBottom: 16,
    gap: 8,
  },
  paymentProviderBadgeText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  paymentStatusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    marginTop: 12,
    gap: 6,
  },
  paymentStatusBadgeUnlocked: {
    backgroundColor: '#E8F5E9',
  },
  paymentStatusBadgeChecking: {
    backgroundColor: '#F3F4F6',
  },
  paymentStatusBadgeLocked: {
    backgroundColor: '#FFF7ED',
  },
  paymentStatusTextUnlocked: {
    fontSize: 13,
    fontWeight: '600',
    color: '#10B981',
  },
  paymentStatusTextChecking: {
    fontSize: 13,
    color: '#666666',
  },
  paymentStatusTextLocked: {
    fontSize: 13,
    fontWeight: '600',
    color: '#F97316',
  },
  paymentIconContainer: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#E0F7FA',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
    marginTop: 8,
  },
  paymentTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#1A1A1A',
    marginBottom: 8,
  },
  paymentDescription: {
    fontSize: 14,
    color: '#666666',
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 20,
    paddingHorizontal: 8,
  },
  paymentPriceContainer: {
    alignItems: 'center',
    marginBottom: 20,
  },
  paymentPriceLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#999999',
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 4,
  },
  paymentPriceSub: {
    fontSize: 13,
    color: '#999999',
    marginTop: 2,
  },
  paymentFeatures: {
    width: '100%',
    marginBottom: 24,
  },
  paymentFeatureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
  },
  paymentFeatureText: {
    fontSize: 14,
    color: '#374151',
  },
  paymentBuyButton: {
    backgroundColor: '#0E7490',
    borderRadius: 14,
    paddingVertical: 16,
    paddingHorizontal: 32,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    width: '100%',
    shadowColor: '#0E7490',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 5,
  },
  paymentBuyButtonDisabled: {
    opacity: 0.7,
  },
  paymentBuyButtonText: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  paymentSecureText: {
    fontSize: 12,
    color: '#999999',
    marginTop: 12,
  },
});

/**
 * The screen as it is registered.
 *
 * The in-progress summary is switched off (config/featureFlags,
 * IN_PROGRESS_SUMMARY_ENABLED). The buttons that open it are not drawn, and
 * this closes the route itself, so nothing else -- a deep link, an older
 * screen -- can land here. While it is off the summary is never mounted and
 * none of its effects run: as it opens it loads the unit's saved deficiencies
 * and writes them back. A wrapper, so the summary's own hooks keep their order.
 */
const GuardedInspectionSummaryScreen = (props: Props) => {
  const { navigation, route } = props;
  // Export in the unit screen's header is the way in while an inspection is
  // in progress: the client's reference site has it there.
  const opened = IN_PROGRESS_SUMMARY_ENABLED || Boolean(route?.params?.openedFromExport);

  useEffect(() => {
    if (opened) return;
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.navigate('Dashboard');
  }, [navigation, opened]);

  if (!opened) return null;
  return <InspectionSummaryScreen {...props} />;
};

export default GuardedInspectionSummaryScreen;
