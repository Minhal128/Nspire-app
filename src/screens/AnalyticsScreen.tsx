import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  SafeAreaView,
  ScrollView,
  Image,
  RefreshControl,
  ActivityIndicator,
  Alert,
  Platform,
  Modal,
  Share,
  Dimensions,
} from 'react-native';
import { LineChart, PieChart } from 'react-native-chart-kit';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as Print from 'expo-print';
import { Ionicons } from '@expo/vector-icons';
import { Picker } from '@react-native-picker/picker';
import Sidebar from '../components/Sidebar';
import IOSPickerModal from '../components/IOSPickerModal';
import { inspectionService, propertyService, authService } from '../services';
import { Property, Inspection } from '../services/api';

// Inspector Dashboard URL - for sharing
const INSPECTOR_DASHBOARD_URL = 'https://nspire-five.vercel.app/login?role=inspector';

// Time period options with default
const TIME_PERIOD_OPTIONS = [
  { label: 'All Time', value: '' },
  { label: 'Last 7 Days', value: '7days' },
  { label: 'Last 30 Days', value: '30days' },
  { label: 'Last 90 Days', value: '90days' },
  { label: 'Last Year', value: 'year' },
];

interface AnalyticsScreenProps {
  navigation: any;
  onMenuPress?: () => void;
}

interface AnalyticsData {
  totalInspections: number;
  compliantCount: number;
  needsAttentionCount: number;
  nonCompliantCount: number;
  propertyPerformance: { name: string; score: number }[];
  commonIssues: { name: string; percentage: number }[];
  trendData?: any;
}

export default function AnalyticsScreen({ navigation, onMenuPress }: AnalyticsScreenProps) {
  const [sidebarVisible, setSidebarVisible] = useState(false);
  const [property, setProperty] = useState('');
  const [timePeriod, setTimePeriod] = useState('');
  const [successModalVisible, setSuccessModalVisible] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [properties, setProperties] = useState<Property[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsData>({
    totalInspections: 0,
    compliantCount: 0,
    needsAttentionCount: 0,
    nonCompliantCount: 0,
    propertyPerformance: [],
    commonIssues: [],
    trendData: null,
  });
  const [user, setUser] = useState<any>(null);

  // iOS Picker Modal states
  const [propertyPickerVisible, setPropertyPickerVisible] = useState(false);
  const [periodPickerVisible, setPeriodPickerVisible] = useState(false);

  // Get property options for picker
  const getPropertyOptions = () => [
    { label: 'All Properties', value: '' },
    ...properties.map(p => ({ label: p.name, value: p._id }))
  ];

  const loadData = useCallback(async () => {
    try {
      // Load user data
      const storedUser = await authService.getStoredUser();
      setUser(storedUser);

      let propertiesData: any = { properties: [] };
      let inspectionsData: any = { inspections: [] };

      // Try to load properties - handle errors gracefully
      try {
        propertiesData = await propertyService.getProperties();
      } catch (propErr) {
        console.log('Could not load properties:', propErr);
      }

      // Try to load inspections - handle errors gracefully
      try {
        inspectionsData = await inspectionService.getInspections({ status: 'completed' });
      } catch (inspErr) {
        console.log('Could not load inspections:', inspErr);
      }

      const propertiesList = propertiesData.properties || propertiesData || [];
      let inspectionsList = inspectionsData.inspections || inspectionsData || [];

      setProperties(propertiesList);

      // Filter by selected property if one is selected
      if (property) {
        inspectionsList = inspectionsList.filter((inspection: any) => {
          const propId = typeof inspection.property === 'object' ? inspection.property?._id : inspection.property;
          return propId === property;
        });
      }

      // Filter by time period
      if (timePeriod) {
        const now = new Date();
        let cutoffDate = new Date();

        switch (timePeriod) {
          case '7days':
            cutoffDate.setDate(now.getDate() - 7);
            break;
          case '30days':
            cutoffDate.setDate(now.getDate() - 30);
            break;
          case '90days':
            cutoffDate.setDate(now.getDate() - 90);
            break;
          case 'year':
            cutoffDate.setFullYear(now.getFullYear() - 1);
            break;
        }

        inspectionsList = inspectionsList.filter((inspection: any) => {
          const inspectionDate = new Date(inspection.completedDate || inspection.scheduledDate || inspection.createdAt);
          return inspectionDate >= cutoffDate;
        });
      }

      // Calculate analytics from inspections
      let compliant = 0;
      let needsAttention = 0;
      let nonCompliant = 0;
      const propertyScores: { [key: string]: { total: number; count: number; name: string } } = {};
      const issueCategories: { [key: string]: number } = {};
      let totalFindings = 0;

      inspectionsList.forEach((inspection: any) => {
        const score = inspection.complianceScore || inspection.score || 0;
        const status = inspection.complianceStatus || (score >= 70 ? 'compliant' : score >= 50 ? 'needs-attention' : 'non-compliant');

        if (status === 'compliant' || score >= 70) compliant++;
        else if (status === 'needs-attention' || score >= 50) needsAttention++;
        else nonCompliant++;

        // Track property performance
        const propId = typeof inspection.property === 'object' ? inspection.property?._id : (inspection.property || inspection.propertyId);
        if (propId) {
          const prop = propertiesList.find((p: Property) => p._id === propId);
          if (!propertyScores[propId]) {
            propertyScores[propId] = { total: 0, count: 0, name: prop?.name || 'Unknown' };
          }
          propertyScores[propId].total += score;
          propertyScores[propId].count++;
        }

        // Extract common issues from findings
        const findings = inspection.findings || inspection.deficiencies || [];
        findings.forEach((finding: any) => {
          // Attempt to extract the specific recorded or AI-detected deficiency name
          const issueName = finding.deficiency?.name || finding.name || finding.itemName || finding.title || finding.category || finding.area || finding.inspectionType || 'General Issue';
          issueCategories[issueName] = (issueCategories[issueName] || 0) + 1;
          totalFindings++;
        });
      });

      const propertyPerformance = Object.values(propertyScores)
        .map(p => ({ name: p.name, score: p.count > 0 ? Math.round(p.total / p.count) : 0 }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      // Calculate common issues as percentages
      const commonIssues = Object.entries(issueCategories)
        .map(([name, count]) => ({
          name,
          percentage: totalFindings > 0 ? Math.round((count / totalFindings) * 100) : 0,
        }))
        .sort((a, b) => b.percentage - a.percentage)
        .slice(0, 6);

      // If no findings data, show default empty state
      const finalCommonIssues = commonIssues.length > 0 ? commonIssues : [
        { name: 'No Issues Detected', percentage: 0 }
      ];

      // Dynamic month trend calculation
      const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const currentDate = new Date();
      const past4Months: { label: string; month: number; year: number; totalScore: number; count: number }[] = [];

      for (let idx = 3; idx >= 0; idx--) {
        const d = new Date(currentDate.getFullYear(), currentDate.getMonth() - idx, 1);
        past4Months.push({
          label: monthNames[d.getMonth()],
          month: d.getMonth(),
          year: d.getFullYear(),
          totalScore: 0,
          count: 0
        });
      }

      inspectionsList.forEach((inspection: any) => {
        const dateStr = inspection.completedDate || inspection.createdAt || inspection.lastSavedAt;
        if (dateStr) {
          const d = new Date(dateStr);
          const m = past4Months.find(x => x.month === d.getMonth() && x.year === d.getFullYear());
          if (m) {
            m.totalScore += Number(inspection.complianceScore || inspection.score || 0);
            m.count += 1;
          }
        }
      });

      let numericData = past4Months.map(m => m.count > 0 ? (m.totalScore / m.count) : 0);
      if (numericData.every(d => d === 0)) numericData = [60, 70, 65, 80];

      const trendData = {
        labels: past4Months.map(m => m.label),
        datasets: [{ data: numericData }]
      };

      setAnalytics({
        trendData,
        totalInspections: inspectionsList.length,
        compliantCount: compliant,
        needsAttentionCount: needsAttention,
        nonCompliantCount: nonCompliant,
        propertyPerformance,
        commonIssues: finalCommonIssues,
      });
    } catch (error) {
      console.error('Error loading analytics:', error);
      // Don't show alert, just log and keep default empty state
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [property, timePeriod]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Reload when filters change
  useEffect(() => {
    if (!loading) {
      setLoading(true);
      loadData();
    }
  }, [property, timePeriod]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    loadData();
  }, [loadData]);

  const handleMenuPress = () => {
    setSidebarVisible(true);
  };

  const handleSidebarNavigate = async (screen: string) => {
    setSidebarVisible(false);
    if (screen === 'Dashboard') {
      // Navigate to correct dashboard based on user role
      const userRole = user?.role || 'inspector';
      const dashboardRoute = authService.getDashboardRoute(userRole);
      navigation.navigate(dashboardRoute as never);
    } else if (screen === 'MyInspections') {
      navigation.navigate('MyInspections' as never);
    } else if (screen === 'Reports') {
      navigation.navigate('Reports' as never);
    } else if (screen === 'Analytics') {
      // Already on Analytics
    } else if (screen === 'Settings') {
      navigation.navigate('Settings' as never);
    } else {
      navigation.navigate(screen as never);
    }
  };

  const handleLogout = async () => {
    try {
      await authService.logout();
      setSidebarVisible(false);
      navigation.reset({
        index: 0,
        routes: [{ name: 'Boarding' as never }],
      });
    } catch (error) {
      console.error('Error logging out:', error);
    }
  };

  // Calculate percentages for pie chart
  const total = analytics.compliantCount + analytics.needsAttentionCount + analytics.nonCompliantCount;
  const compliantPercent = total > 0 ? Math.round((analytics.compliantCount / total) * 100) : 0;
  const needsAttentionPercent = total > 0 ? Math.round((analytics.needsAttentionCount / total) * 100) : 0;
  const nonCompliantPercent = total > 0 ? Math.round((analytics.nonCompliantCount / total) * 100) : 0;

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#0E7490" />
          <Text style={styles.loadingText}>Loading analytics...</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <>
      {/* Sidebar Modal */}
      <Modal
        visible={sidebarVisible}
        animationType="fade"
        transparent={true}
        onRequestClose={() => setSidebarVisible(false)}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setSidebarVisible(false)}
        >
          <View style={styles.sidebarContainer}>
            <Sidebar
              onClose={() => setSidebarVisible(false)}
              onNavigate={handleSidebarNavigate}
              onLogout={handleLogout}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      <SafeAreaView style={styles.container}>
        {/* Header with White Bar */}
        <View style={styles.headerContainer}>
          <View style={styles.headerBar}>
            <TouchableOpacity onPress={onMenuPress || handleMenuPress}>
              <Ionicons name="menu" size={28} color="#1F2937" />
            </TouchableOpacity>
            <Image
              source={require('../../public/logo.png')}
              style={styles.headerLogo}
              resizeMode="contain"
            />
            <TouchableOpacity onPress={() => navigation.navigate("Notifications" as any)}>
              <Ionicons name="notifications-outline" size={28} color="#1F2937" />
            </TouchableOpacity>
          </View>
        </View>

        <ScrollView
          style={styles.scrollView}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={['#0E7490']} />
          }
        >
          {/* Title Section */}
          <View style={styles.titleSection}>
            <Text style={styles.title}>Analytics & Insights</Text>
            <Text style={styles.subtitle}>
              Track inspection performance and compliance trends across all your properties
            </Text>
          </View>

          {/* Filters Section */}
          <View style={styles.filtersSection}>
            <Text style={styles.filtersTitle}>Filters</Text>

            <View style={styles.filtersRow}>
              <View style={styles.filterItem}>
                <View style={styles.pickerContainer}>
                  {Platform.OS === 'ios' ? (
                    <TouchableOpacity
                      style={styles.iosPickerButton}
                      onPress={() => setPropertyPickerVisible(true)}
                    >
                      <Text style={[styles.iosPickerText, !property && { color: '#9CA3AF' }]}>
                        {property ? properties.find(p => p._id === property)?.name || property : "All Properties"}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <Picker
                      selectedValue={property}
                      onValueChange={(itemValue: string) => setProperty(itemValue)}
                      style={styles.picker}
                    >
                      <Picker.Item label="All Properties" value="" />
                      {properties.map((p) => (
                        <Picker.Item key={p._id} label={p.name} value={p._id} />
                      ))}
                    </Picker>
                  )}
                  <Ionicons
                    name="chevron-down"
                    size={18}
                    color="#6B7280"
                    style={styles.pickerIcon}
                  />
                </View>
              </View>

              <View style={styles.filterItem}>
                <View style={styles.pickerContainer}>
                  {Platform.OS === 'ios' ? (
                    <TouchableOpacity
                      style={styles.iosPickerButton}
                      onPress={() => setPeriodPickerVisible(true)}
                    >
                      <Text style={[styles.iosPickerText, !timePeriod && { color: '#9CA3AF' }]}>
                        {timePeriod === '7days' ? 'Last 7 Days' : timePeriod === '30days' ? 'Last 30 Days' : timePeriod === '90days' ? 'Last 90 Days' : timePeriod === 'year' ? 'Last Year' : "Time Period"}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <Picker
                      selectedValue={timePeriod}
                      onValueChange={(itemValue: string) => setTimePeriod(itemValue)}
                      style={styles.picker}
                    >
                      <Picker.Item label="Time Period" value="" />
                      <Picker.Item label="Last 7 Days" value="7days" />
                      <Picker.Item label="Last 30 Days" value="30days" />
                      <Picker.Item label="Last 90 Days" value="90days" />
                      <Picker.Item label="Last Year" value="year" />
                    </Picker>
                  )}
                  <Ionicons
                    name="chevron-down"
                    size={18}
                    color="#6B7280"
                    style={styles.pickerIcon}
                  />
                </View>
              </View>
            </View>

            <TouchableOpacity
              style={styles.applyButton}
              onPress={() => {
                console.log('Applying filters:', { property, timePeriod });
                // Filter analytics data based on selections
              }}
            >
              <Text style={styles.applyButtonText}>Apply</Text>
            </TouchableOpacity>
          </View>

          {/* Overall Compliance Trend Chart */}
          <View style={styles.chartCard}>
            <Text style={styles.chartTitle}>Overall Compliance Trend</Text>
            <View style={{ alignItems: 'center', marginTop: 10 }}>
              {analytics.trendData && analytics.trendData.labels && analytics.trendData.labels.length > 0 ? (
                <LineChart
                  data={analytics.trendData as any}
                  width={Dimensions.get('window').width - 70}
                  height={220}
                  chartConfig={{
                    backgroundColor: '#ffffff',
                    backgroundGradientFrom: '#ffffff',
                    backgroundGradientTo: '#ffffff',
                    decimalPlaces: 0,
                    color: (opacity = 1) => `rgba(16, 185, 129, ${opacity})`,
                    labelColor: (opacity = 1) => `rgba(107, 114, 128, ${opacity})`,
                    style: { borderRadius: 16 },
                    propsForDots: { r: '4', strokeWidth: '2', stroke: '#059669' },
                  }}
                  bezier
                  style={{ marginVertical: 8, borderRadius: 16 }}
                />
              ) : (
                <Text style={{ color: '#6B7280', marginVertical: 30 }}>Loading chart...</Text>
              )}
            </View>
            <View style={styles.chartXAxis}>
              <Text style={styles.xAxisLabel}>Jan</Text>
              <Text style={styles.xAxisLabel}>Feb</Text>
              <Text style={styles.xAxisLabel}>March</Text>
              <Text style={styles.xAxisLabel}>April</Text>
            </View>
          </View>

          {/* Property Performance */}
          <View style={styles.performanceCard}>
            <Text style={styles.cardTitle}>Property Performance</Text>

            {analytics.propertyPerformance.length === 0 ? (
              <Text style={styles.noDataText}>No property data available</Text>
            ) : (
              analytics.propertyPerformance.map((prop, index) => (
                <View key={index} style={styles.performanceItem}>
                  <Text style={styles.performanceLabel}>{prop.name}</Text>
                  <View style={styles.progressBarContainer}>
                    <View
                      style={[
                        styles.progressBar,
                        prop.score >= 70 ? styles.greenProgress : prop.score >= 50 ? styles.yellowProgress : styles.redProgress,
                        { width: `${prop.score}%` }
                      ]}
                    />
                  </View>
                  <Text style={styles.scoreText}>{prop.score}%</Text>
                </View>
              ))
            )}
          </View>

          {/* Recorded Deficiencies */}
          <View style={styles.issuesCard}>
            <Text style={styles.cardTitle}>Recorded Deficiencies</Text>

            {analytics.commonIssues.map((issue, index) => (
              <View key={index} style={styles.issueItem}>
                <Text style={styles.issueLabel} numberOfLines={2}>{issue.name}</Text>
                <View style={styles.issueBarContainer}>
                  <View style={[styles.issueBar, { width: `${issue.percentage}%` }]} />
                </View>
                <Text style={styles.issuePercent}>{issue.percentage}%</Text>
              </View>
            ))}
          </View>

          {/* Compliance Distribution */}
          <View style={styles.distributionCard}>
            <Text style={styles.cardTitle}>Compliance Distribution</Text>

            <View style={{ alignItems: 'center', marginTop: -20, marginBottom: -20 }}>
              <PieChart
                data={[
                  {
                    name: "Compliant",
                    count: analytics.compliantCount || 1, // Fallback to 1 to show visual if empty
                    color: "#10B981",
                    legendFontColor: "#374151",
                    legendFontSize: 13
                  },
                  {
                    name: "Attention",
                    count: analytics.needsAttentionCount,
                    color: "#F59E0B",
                    legendFontColor: "#374151",
                    legendFontSize: 13
                  },
                  {
                    name: "Non-Comp.",
                    count: analytics.nonCompliantCount,
                    color: "#EF4444",
                    legendFontColor: "#374151",
                    legendFontSize: 13
                  }
                ].filter(item => item.count !== undefined)}
                width={Dimensions.get('window').width - 70}
                height={200}
                chartConfig={{
                  color: (opacity = 1) => `rgba(0, 0, 0, ${opacity})`,
                }}
                accessor={"count"}
                backgroundColor={"transparent"}
                paddingLeft={"15"}
                center={[0, 0]}
                absolute
              />
            </View>
          </View>

          <View style={styles.actionButtonsContainer}>
            <TouchableOpacity
              style={styles.exportButton}
              onPress={async () => {
                try {
                  setLoading(true);
                  const htmlContent = `
                  <html>
                    <head>
                      <style>
                        body { font-family: 'Helvetica', sans-serif; padding: 20px; color: #1F2937; }
                        h1 { color: #0E7490; border-bottom: 2px solid #0E7490; padding-bottom: 10px; }
                        .summary { margin: 20px 0; padding: 15px; background: #F3F4F6; border-radius: 8px; }
                        .stat { margin-bottom: 10px; font-size: 16px; }
                        .stat-label { font-weight: bold; }
                        .section-title { font-size: 18px; font-weight: bold; margin: 25px 0 15px; color: #374151; }
                        table { width: 100%; border-collapse: collapse; }
                        th, td { text-align: left; padding: 12px; border-bottom: 1px solid #E5E7EB; }
                        th { background-color: #F9FAFB; }
                      </style>
                    </head>
                    <body>
                      <h1>NSPIRE Analytics Report</h1>
                      <p>Generated: ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}</p>
                      <div class="summary">
                        <div class="stat"><span class="stat-label">Total Inspections:</span> ${analytics.totalInspections}</div>
                        <div class="stat"><span class="stat-label">Compliant:</span> ${analytics.compliantCount} (${compliantPercent}%)</div>
                        <div class="stat"><span class="stat-label">Needs Attention:</span> ${analytics.needsAttentionCount} (${needsAttentionPercent}%)</div>
                        <div class="stat"><span class="stat-label">Non-Compliant:</span> ${analytics.nonCompliantCount} (${nonCompliantPercent}%)</div>
                      </div>
                      <div class="section-title">Property Performance</div>
                      <table>
                        <thead><tr><th>Property</th><th>Score</th></tr></thead>
                        <tbody>
                          ${analytics.propertyPerformance.map(p => `<tr><td>${p.name}</td><td>${p.score}%</td></tr>`).join('')}
                        </tbody>
                      </table>
                    </body>
                  </html>
                `;
                  if (Platform.OS === 'web') {
                    const win = window.open('', '_blank');
                    if (win) {
                      win.document.write(htmlContent);
                      win.document.close();
                      setTimeout(() => win.print(), 600);
                    }
                  } else {
                    const { uri } = await Print.printToFileAsync({ html: htmlContent });
                    if (await Sharing.isAvailableAsync()) {
                      await Sharing.shareAsync(uri, { mimeType: 'application/pdf', dialogTitle: 'Analytics Report' });
                    }
                  }
                } catch (error) {
                  console.error('PDF Export error:', error);
                  Alert.alert('Error', 'Failed to generate PDF report');
                } finally {
                  setLoading(false);
                }
              }}
            >
              <Ionicons name="download-outline" size={18} color="#FFFFFF" />
              <Text style={styles.exportButtonText}>Export PDF Report</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.shareButton}
              onPress={async () => {
                try {
                  await Clipboard.setStringAsync(INSPECTOR_DASHBOARD_URL);
                  setSuccessMessage('Dashboard link copied to clipboard!');
                  setSuccessModalVisible(true);
                } catch (error) {
                  console.error('Clipboard error:', error);
                }
              }}
            >
              <Ionicons name="share-social-outline" size={18} color="#0E7490" />
              <Text style={styles.shareButtonText}>Share Dashboard</Text>
            </TouchableOpacity>
          </View>

          <View style={{ height: 40 }} />
        </ScrollView>
      </SafeAreaView>

      <Modal
        visible={successModalVisible}
        animationType="fade"
        transparent={true}
        onRequestClose={() => setSuccessModalVisible(false)}
      >
        <View style={styles.successModalOverlay}>
          <View style={styles.successModalContent}>
            <Ionicons name="checkmark-circle" size={64} color="#10B981" />
            <Text style={styles.successModalTitle}>Success!</Text>
            <Text style={styles.successModalMessage}>{successMessage}</Text>
            <TouchableOpacity
              style={styles.successModalButton}
              onPress={() => setSuccessModalVisible(false)}
            >
              <Text style={styles.successModalButtonText}>OK</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <IOSPickerModal
        visible={propertyPickerVisible}
        title="Select Property"
        options={getPropertyOptions()}
        selectedValue={property}
        onSelect={setProperty}
        onClose={() => setPropertyPickerVisible(false)}
      />

      <IOSPickerModal
        visible={periodPickerVisible}
        title="Select Time Period"
        options={TIME_PERIOD_OPTIONS}
        selectedValue={timePeriod}
        onSelect={setTimePeriod}
        onClose={() => setPeriodPickerVisible(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#CEF8FF',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    marginTop: 12,
    fontSize: 16,
    color: '#6B7280',
  },
  noDataText: {
    fontSize: 14,
    color: '#6B7280',
    textAlign: 'center',
    paddingVertical: 20,
  },
  scoreText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1F2937',
    marginLeft: 8,
    minWidth: 35,
  },
  issuePercent: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1F2937',
    marginLeft: 8,
    minWidth: 35,
  },
  yellowProgress: {
    backgroundColor: '#FBBF24',
  },
  headerContainer: {
    backgroundColor: '#0E7490',
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 20,
  },
  headerBar: {
    backgroundColor: '#FFFFFF',
    borderRadius: 15,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 16,
    marginTop: 15,
  },
  headerLogo: {
    width: 114,
    height: 65,
  },
  scrollView: {
    flex: 1,
  },
  titleSection: {
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 15,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: '#1F2937',
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 13,
    color: '#374151',
    lineHeight: 18,
  },
  filtersSection: {
    paddingHorizontal: 20,
    marginBottom: 20,
  },
  filtersTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#1F2937',
    marginBottom: 12,
  },
  filtersRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 15,
  },
  filterItem: {
    flex: 1,
  },
  pickerContainer: {
    backgroundColor: '#FFFFFF',
    borderRadius: 8,
    position: 'relative',
    borderWidth: 1,
    borderColor: '#E5E7EB',
    minHeight: 55,
    justifyContent: 'center',
  },
  picker: {
    height: 55,
    color: '#1F2937',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  pickerIcon: {
    position: 'absolute',
    right: 12,
    top: 18,
    pointerEvents: 'none',
  },
  applyButton: {
    backgroundColor: '#0E7490',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    width: 100,
  },
  applyButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  chartCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 20,
    marginHorizontal: 20,
    marginBottom: 20,
  },
  chartTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#1F2937',
    marginBottom: 15,
  },
  chartContainer: {
    flexDirection: 'row',
    height: 200,
  },
  chartYAxis: {
    width: 30,
    justifyContent: 'space-between',
    paddingRight: 8,
  },
  yAxisLabel: {
    fontSize: 10,
    color: '#9CA3AF',
  },
  chartArea: {
    flex: 1,
    backgroundColor: '#F9FAFB',
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
  },
  chartLines: {
    width: '100%',
    height: '100%',
    position: 'relative',
  },
  gridLine: {
    position: 'absolute',
    width: '100%',
    height: 1,
    backgroundColor: '#E5E7EB',
    top: '20%',
  },
  lineChartContainer: {
    width: '100%',
    height: '100%',
    position: 'relative',
  },
  greenLineTop: {
    position: 'absolute',
    top: '20%',
    left: 0,
    right: 0,
    height: 3,
    backgroundColor: '#10B981',
    borderRadius: 2,
    transform: [{ translateY: 20 }],
  },
  yellowLineBottom: {
    position: 'absolute',
    top: '40%',
    left: 0,
    right: 0,
    height: 3,
    backgroundColor: '#FBBF24',
    borderRadius: 2,
    transform: [{ translateY: 10 }],
  },
  chartXAxis: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    marginTop: 10,
    marginLeft: 30,
  },
  xAxisLabel: {
    fontSize: 11,
    color: '#6B7280',
  },
  performanceCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 20,
    marginHorizontal: 20,
    marginBottom: 20,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#1F2937',
    marginBottom: 15,
  },
  performanceItem: {
    marginBottom: 15,
  },
  performanceLabel: {
    fontSize: 13,
    color: '#374151',
    marginBottom: 8,
  },
  progressBarContainer: {
    height: 12,
    backgroundColor: '#E5E7EB',
    borderRadius: 6,
    overflow: 'hidden',
  },
  progressBar: {
    height: '100%',
    borderRadius: 6,
  },
  greenProgress: {
    backgroundColor: '#10B981',
  },
  redProgress: {
    backgroundColor: '#EF4444',
  },
  issuesCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 20,
    marginHorizontal: 20,
    marginBottom: 20,
  },
  issueItem: {
    marginBottom: 12,
  },
  issueLabel: {
    fontSize: 13,
    color: '#374151',
    marginBottom: 6,
  },
  issueBarContainer: {
    height: 12,
    backgroundColor: '#E5E7EB',
    borderRadius: 6,
    overflow: 'hidden',
  },
  issueBar: {
    height: '100%',
    backgroundColor: '#000000',
    borderRadius: 6,
  },
  distributionCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 20,
    marginHorizontal: 20,
    marginBottom: 20,
  },
  pieChartContainer: {
    alignItems: 'center',
    marginVertical: 20,
  },
  pieChart: {
    width: 150,
    height: 150,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pieChartCircle: {
    width: 150,
    height: 150,
    borderRadius: 75,
    overflow: 'hidden',
    position: 'relative',
  },
  pieSliceGreen: {
    position: 'absolute',
    width: '50%',
    height: '100%',
    backgroundColor: '#4ADE80',
    left: 0,
  },
  pieSliceYellow: {
    position: 'absolute',
    width: '50%',
    height: '50%',
    backgroundColor: '#FCD34D',
    right: 0,
    top: 0,
  },
  pieSliceRed: {
    position: 'absolute',
    width: '50%',
    height: '50%',
    backgroundColor: '#F87171',
    right: 0,
    bottom: 0,
  },
  legend: {
    marginTop: 10,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  legendDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    marginRight: 10,
  },
  greenDot: {
    backgroundColor: '#4ADE80',
  },
  yellowDot: {
    backgroundColor: '#FCD34D',
  },
  redDot: {
    backgroundColor: '#F87171',
  },
  legendText: {
    fontSize: 14,
    color: '#374151',
  },
  actionButtonsContainer: {
    flexDirection: 'row',
    paddingHorizontal: 20,
    gap: 10,
    marginBottom: 20,
  },
  exportButton: {
    flex: 1,
    backgroundColor: '#0E7490',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
  },
  exportButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  shareButton: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 2,
    borderColor: '#0E7490',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
  },
  shareButtonText: {
    color: '#0E7490',
    fontSize: 14,
    fontWeight: '600',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
  },
  sidebarContainer: {
    width: 280,
    height: '100%',
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 2, height: 0 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 5,
  },
  successModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  successModalContent: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 32,
    alignItems: 'center',
    width: '80%',
    maxWidth: 400,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 5,
  },
  successModalTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: '#1F2937',
    marginTop: 16,
    marginBottom: 8,
  },
  successModalMessage: {
    fontSize: 15,
    color: '#6B7280',
    textAlign: 'center',
    marginBottom: 24,
    lineHeight: 22,
  },
  successModalButton: {
    backgroundColor: '#0E7490',
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 48,
  },
  successModalButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
  iosPickerButton: {
    height: 55,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  iosPickerText: {
    fontSize: 14,
    color: '#374151',
  },
});
