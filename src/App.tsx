import { lazy, Suspense } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet, useLocation } from 'react-router';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ObservabilityIdentifier } from './observability/ObservabilityIdentifier';
import { UserRealtimeBus } from './hooks/useUserRealtimeBus';
import { KeyboardShortcutsOverlay } from './components/KeyboardShortcutsOverlay';
import { PastDueBanner } from './components/billing/PastDueBanner';
import { HelpWidget } from './components/HelpWidget';
import { EnergyProvider } from './contexts/EnergyContext';
import { SubscriptionProvider } from './contexts/SubscriptionContext';
import { TasksProvider } from './contexts/TasksContext';
import { TeamProvider } from './contexts/TeamContext';
import { AIProvider } from './contexts/AIContext';
import { OpenClawProvider } from './contexts/OpenClawContext';
import { GamificationPreferencesProvider } from './utils/gamification-preferences';
import { GamificationProvider } from './contexts/GamificationContext';
import { UserProfileProvider } from './utils/user-profile';
import { UserPreferencesProvider } from './utils/user-preferences';
import { CalendarNavigationProvider } from './contexts/CalendarNavigationContext';
import { PermissionProvider } from './hooks/usePermissions';
import { ContinuityProvider } from './contexts/ContinuityContext';
import { Toaster } from 'sonner';
import { ErrorBoundary } from './components/ErrorBoundary';
import { EmailQueueProcessor } from './components/EmailQueueProcessor';
import { FloatingFeedbackButton } from './components/FloatingFeedbackButton';
import { ParticleTransitionProvider } from './components/ParticleTransition';

import { NexusVoiceCallProvider } from './contexts/NexusVoiceCallContext';
import { NexusVoiceOverlay } from './components/NexusVoiceOverlay';
import { SharedMarketingOrb } from './components/SharedMarketingOrb';
import { DashboardLayout } from './components/layout/DashboardLayout';
import { ProtectedRoute } from './components/ProtectedRoute';
import { AnalyticsTracker } from './components/analytics/AnalyticsTracker';
import { CookieConsentBanner } from './components/CookieConsentBanner';

import { BfcacheRouterSync, CapacitorRouterSync } from './components/RouterStability';
import { MarketingShell } from './components/layout/MarketingShell';
import { AppLayout } from './components/app/AppLayout';
import { AiPageChromeProvider } from './contexts/AiPageChromeContext';
import { AppToaster } from './components/ui/app-toaster';
import { ConfirmDialogProvider } from './components/ui/confirm-dialog';
import { TaskCalendarSync } from './components/TaskCalendarSync';
import type { ReactNode } from 'react';

const PageLoading = () => (
  <div className="flex items-center justify-center min-h-screen bg-background">
    <div className="flex flex-col items-center gap-3">
      <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      <p className="text-sm text-muted-foreground">Loading...</p>
    </div>
  </div>
);

// ============================================================================
// LAZY PAGE IMPORTS
// ============================================================================

const LandingPage = lazy(() => import('./components/pages/LandingPage').then(m => ({ default: m.LandingPage })));
const LandingPageElite = lazy(() =>
  import('./components/pages/LandingPageElite').then((m) => ({ default: m.LandingPageElite })),
);
const CortexShieldLandingPage = lazy(() =>
  import('./components/pages/CortexShieldLandingPage').then((m) => ({ default: m.CortexShieldLandingPage })),
);
const DashboardPage = lazy(() => import('./components/pages/DashboardPage').then(m => ({ default: m.DashboardPage })));
const TasksGoalsPage = lazy(() => import('./components/pages/TasksGoalsPage').then(m => ({ default: m.TasksGoalsPage })));
const CalendarEventsPage = lazy(() => import('./components/pages/CalendarEventsPage').then(m => ({ default: m.CalendarEventsPage })));
const AIAssistantPage = lazy(() => import('./components/pages/AIAssistantPage').then(m => ({ default: m.AIAssistantPage })));
const EnergyFocusPage = lazy(() => import('./components/pages/EnergyFocusPageV2').then(m => ({ default: m.EnergyFocusPage })));
const ResonanceEnginePage = lazy(() => import('./components/pages/ResonanceEnginePage').then(m => ({ default: m.ResonanceEnginePage })));
const SecondBrainPage = lazy(() => import('./components/pages/SecondBrainPage').then(m => ({ default: m.SecondBrainPage })));
const TeamCollaborationPage = lazy(() => import('./components/pages/TeamCollaborationPage').then(m => ({ default: m.TeamCollaborationPage })));
const AnalyticsInsightsPage = lazy(() => import('./components/pages/AnalyticsInsightsPage').then(m => ({ default: m.AnalyticsInsightsPage })));
const FinancialsPage = lazy(() => import('./components/pages/FinancialsPage').then(m => ({ default: m.FinancialsPage })));
const GamificationHubPage = lazy(() => import('./components/pages/GamificationHubPage').then(m => ({ default: m.GamificationHubPage })));
const GamificationHubPageV2 = lazy(() => import('./components/pages/GamificationHubPageV2').then(m => ({ default: m.GamificationHubPageV2 })));
const IntegrationsPage = lazy(() => import('./components/pages/IntegrationsPage').then(m => ({ default: m.IntegrationsPage })));
const EmailHubPage = lazy(() => import('./components/pages/EmailHubPage').then(m => ({ default: m.EmailHubPage })));
const EnterpriseToolsPage = lazy(() => import('./components/pages/EnterpriseToolsPage').then(m => ({ default: m.EnterpriseToolsPage })));
const ScriptsTemplatesPage = lazy(() => import('./components/pages/ScriptsTemplatesPage').then(m => ({ default: m.ScriptsTemplatesPage })));
const TeamScriptsPage = lazy(() => import('./components/pages/TeamScriptsPage').then(m => ({ default: m.TeamScriptsPage })));
const SettingsPage = lazy(() => import('./components/pages/SettingsPage').then(m => ({ default: m.SettingsPage })));
const FilesLibraryPage = lazy(() => import('./components/pages/FilesLibraryPage').then(m => ({ default: m.FilesLibraryPage })));
const CortexDemo = lazy(() => import('./components/cortex/CortexDemo'));
const CortexFacePage = lazy(() => import('./components/cortex/CortexFacePage'));
const CortexMeetingTeleprompter = lazy(() => import('./components/cortex/CortexMeetingTeleprompter'));
const CortexMobileCompanion = lazy(() => import('./components/cortex/CortexMobileCompanion'));
const CortexVisualizerPage = lazy(() => import('./components/cortex/CortexVisualizerPage'));
/** Local holographic companion — only at /cortana (never global). */
const CortanaPage = lazy(() => import('./components/cortana/CortanaPage'));
const OnboardingPage = lazy(() => import('./components/pages/OnboardingPage').then(m => ({ default: m.OnboardingPage })));
const AuthCallbackPage = lazy(() => import('./components/pages/AuthCallbackPage').then(m => ({ default: m.AuthCallbackPage })));
const OAuthCallbackPage = lazy(() => import('./components/pages/OAuthCallbackPage').then(m => ({ default: m.OAuthCallbackPage })));
const DesignSystemShowcase = lazy(() => import('./components/pages/DesignSystemShowcase').then(m => ({ default: m.DesignSystemShowcase })));
const ProgressAnimationShowcase = lazy(() => import('./components/ProgressAnimationShowcase').then(m => ({ default: m.ProgressAnimationShowcase })));
const ProfileMenuExample = lazy(() => import('./components/ProfileMenuExample').then(m => ({ default: m.ProfileMenuExample })));
const EventTaskSystemDemo = lazy(() => import('./components/EventTaskSystemDemo').then(m => ({ default: m.EventTaskSystemDemo })));
const PermissionTestingDashboard = lazy(() => import('./components/PermissionTestingDashboard').then(m => ({ default: m.PermissionTestingDashboard })));
const LucidDashboardPage = lazy(() => import('./components/pages/LucidDashboardPage').then(m => ({ default: m.LucidDashboardPage })));
const AboutPage = lazy(() => import('./components/pages/AboutPage').then(m => ({ default: m.AboutPage })));
const CareersPage = lazy(() => import('./components/pages/CareersPage').then(m => ({ default: m.CareersPage })));
const BlogPage = lazy(() => import('./components/pages/BlogPage').then(m => ({ default: m.BlogPage })));
const BlogPostPage = lazy(() => import('./components/pages/BlogPostPage').then(m => ({ default: m.BlogPostPage })));
const PressKitPage = lazy(() => import('./components/pages/PressKitPage').then(m => ({ default: m.PressKitPage })));
const DocsPage = lazy(() => import('./components/pages/DocsPage').then(m => ({ default: m.DocsPage })));
const HelpCenterPage = lazy(() => import('./components/pages/HelpCenterPage').then(m => ({ default: m.HelpCenterPage })));
const ApiPage = lazy(() => import('./components/pages/ApiPage').then(m => ({ default: m.ApiPage })));
const CommunityPage = lazy(() => import('./components/pages/CommunityPage').then(m => ({ default: m.CommunityPage })));
const PrivacyPage = lazy(() => import('./components/pages/PrivacyPage').then(m => ({ default: m.PrivacyPage })));
const TermsPage = lazy(() => import('./components/pages/TermsPage').then(m => ({ default: m.TermsPage })));
const TrustPage = lazy(() => import('./components/pages/TrustPage').then(m => ({ default: m.TrustPage })));
const ChangelogPage = lazy(() => import('./components/pages/ChangelogPage').then(m => ({ default: m.ChangelogPage })));
const ApiDocsPage = lazy(() => import('./components/pages/ApiDocsPage').then(m => ({ default: m.ApiDocsPage })));
const SecurityPage = lazy(() => import('./components/pages/SecurityPage').then(m => ({ default: m.SecurityPage })));
const ForgotPasswordPage = lazy(() => import('./components/pages/ForgotPasswordPage').then(m => ({ default: m.ForgotPasswordPage })));
const LoginPage = lazy(() => import('./components/pages/LoginPage').then(m => ({ default: m.LoginPage })));
const SignupPage = lazy(() => import('./components/pages/SignupPage').then(m => ({ default: m.SignupPage })));
const LogoutPage = lazy(() => import('./components/pages/LogoutPage').then(m => ({ default: m.LogoutPage })));
const FeaturesPage = lazy(() => import('./components/pages/FeaturesPage').then(m => ({ default: m.FeaturesPage })));
const PricingPage = lazy(() => import('./components/pages/PricingPage').then(m => ({ default: m.PricingPage })));
const FAQPage = lazy(() => import('./components/pages/FAQPage').then(m => ({ default: m.FAQPage })));
const ContactSalesPage = lazy(() => import('./components/pages/ContactSalesPage').then(m => ({ default: m.ContactSalesPage })));
const AppDashboardPage = lazy(() => import('./components/app/pages/AppDashboardPage').then(m => ({ default: m.AppDashboardPage })));
const AppTasksPage = lazy(() => import('./components/app/pages/AppTasksPage').then(m => ({ default: m.AppTasksPage })));
const AppCalendarPage = lazy(() => import('./components/app/pages/AppCalendarPage').then(m => ({ default: m.AppCalendarPage })));
const AppAIPage = lazy(() => import('./components/app/pages/AppAIPage').then(m => ({ default: m.AppAIPage })));
const AppFinancialPage = lazy(() => import('./components/app/pages/AppFinancialPage').then(m => ({ default: m.AppFinancialPage })));
const AppSettingsPage = lazy(() => import('./components/app/pages/AppSettingsPage').then(m => ({ default: m.AppSettingsPage })));
const AppProfilePage = lazy(() => import('./components/app/pages/AppProfilePage').then(m => ({ default: m.AppProfilePage })));

// Revolutionary components — energy-first experience
const RapidOnboardingFlow = lazy(() => import('./components/RapidOnboardingFlow').then(m => ({ default: m.RapidOnboardingFlow })));
const ResonanceWeeklyReport = lazy(() => import('./components/ResonanceWeeklyReport').then(m => ({ default: m.ResonanceWeeklyReport })));
const TeamEnergyDashboard = lazy(() => import('./components/TeamEnergyDashboard').then(m => ({ default: m.TeamEnergyDashboard })));
const ResonanceShareCard = lazy(() => import('./components/ResonanceShareCard').then(m => ({ default: m.ResonanceShareCard })));
const LandingHeroRevolutionary = lazy(() => import('./components/LandingHeroRevolutionary').then(m => ({ default: m.LandingHeroRevolutionary })));
const EnergySchedulingGuidePage = lazy(() => import('./components/EnergySchedulingGuidePage').then(m => ({ default: m.EnergySchedulingGuidePage })));

// ============================================================================
// DASHBOARD PROVIDERS — only mount on authenticated/dashboard routes
// ============================================================================

function DashboardProviders({ children }: { children: ReactNode }) {
  return (
    <SubscriptionProvider>
    <EnergyProvider>
      <TasksProvider>
        <TeamProvider>
          <AIProvider>
            <OpenClawProvider autoConnect={false}>
              <GamificationPreferencesProvider>
                <GamificationProvider>
                    <UserPreferencesProvider>
                      <CalendarNavigationProvider>
                        <PermissionProvider>
                          <ContinuityProvider>
                            <EmailQueueProcessor />
                            <NexusVoiceOverlay />
                            <TaskCalendarSync />
                            <AppToaster />
                            <ConfirmDialogProvider />
                            {children}
                          </ContinuityProvider>
                        </PermissionProvider>
                      </CalendarNavigationProvider>
                    </UserPreferencesProvider>
                </GamificationProvider>
              </GamificationPreferencesProvider>
            </OpenClawProvider>
          </AIProvider>
        </TeamProvider>
      </TasksProvider>
    </EnergyProvider>
    </SubscriptionProvider>
  );
}

// ============================================================================
// DASHBOARD SHELL — single Router tree (Outlet), NOT nested <Routes> under path="/*"
// React Router 6/7: a second <Routes> inside a splat parent can strand navigation updates.
// ============================================================================

function DashboardShell() {
  return (
    <DashboardProviders>
      <DashboardLayout>
        <Outlet />
      </DashboardLayout>
    </DashboardProviders>
  );
}

/**
 * Unknown paths (must be a root-level splat, not nested under a pathless layout).
 * If this lives inside `<Route element={<DashboardShell />}>` as `path="*"`, React Router 7
 * can match `/login` / `/signup` to that splat before the explicit auth routes — unauthenticated
 * users then hit `<Navigate to="/" />` and “Sign in” appears to reload the landing page.
 */
function DashboardCatchAll() {
  const { user, loading } = useAuth();
  if (loading) {
    return <PageLoading />;
  }
  return <Navigate to={user ? '/dashboard' : '/'} replace />;
}

// ============================================================================
// APP — Two-branch architecture
//
// Marketing path: AuthProvider → Router → NexusVoice + ParticleTransition → page
//   (2 providers, instant render)
//
// Dashboard path: AuthProvider → Router → 12 additional providers → page
//   (full stack, only when needed)
// ============================================================================

function RootRouteElement() {
  const isExplicitWeb = typeof window !== 'undefined' && window.location.search.includes('view=web');
  const isNativeOrCompanion = typeof window !== 'undefined' && !isExplicitWeb && (
    window.location.protocol === 'cortex:' ||
    window.location.protocol === 'capacitor:' ||
    window.location.protocol === 'ionic:' ||
    !!(window as any).Capacitor?.isNativePlatform?.() ||
    (window as any).Capacitor?.getPlatform?.() === 'ios' ||
    (window as any).Capacitor?.platform === 'ios' ||
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as any).standalone === true ||
    window.location.search.includes('platform=mobile') ||
    window.location.search.includes('cortex') ||
    window.location.hash.includes('cortex')
  );

  if (isNativeOrCompanion) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<PageLoading />}>
          <CortexMobileCompanion />
        </Suspense>
      </ErrorBoundary>
    );
  }

  return <LandingPage />;
}

function GuardedToaster() {
  const location = useLocation();
  // Immersive visualizer and Cortex HUD surfaces (/cortex/*, /visualizer) never show global app toasts
  const suppressed = location.pathname.startsWith('/cortex') || location.pathname === '/visualizer';
  if (suppressed) return null;
  return <Toaster position="top-right" richColors closeButton />;
}

// Billing only matters on the real app surfaces — mounting PastDueBanner on
// /cortex/* or /visualizer fires Stripe edge-function calls that can only
// 402 there. Gating the mount keeps the kiosk console clean.
function RouteGatedPastDueBanner() {
  const location = useLocation();
  if (location.pathname.startsWith('/cortex') || location.pathname === '/visualizer') return null;
  return <PastDueBanner />;
}

function AppContent() {
  return (
    <AuthProvider>
      <UserProfileProvider>
      <Router>
        <BfcacheRouterSync />
        <CapacitorRouterSync />
        <AnalyticsTracker />
        <ObservabilityIdentifier />
        <UserRealtimeBus />
        <KeyboardShortcutsOverlay />
        <RouteGatedPastDueBanner />
        <HelpWidget />
        <CookieConsentBanner />
        <GuardedToaster />
        <SharedMarketingOrb />
        <NexusVoiceCallProvider>
          <ParticleTransitionProvider>
            <Suspense fallback={<PageLoading />}>
              <Routes>
                {/* ── Marketing routes — lightweight, no dashboard providers ── */}
                <Route path="/" element={<RootRouteElement />} />
                <Route path="/index.html" element={<RootRouteElement />} />
                <Route path="/landing-elite" element={<LandingPageElite />} />
          <Route path="/landing-v2" element={<LandingHeroRevolutionary />} />
          <Route path="/cortexshield" element={<CortexShieldLandingPage />} />
          <Route path="/guide/energy-scheduling" element={<EnergySchedulingGuidePage />} />
                <Route element={<MarketingShell />}>
                  <Route path="/features" element={null} />
                  <Route path="/pricing" element={null} />
                  <Route path="/faq" element={null} />
                </Route>
                <Route path="/contact" element={<ContactSalesPage />} />
                <Route path="/about" element={<AboutPage />} />
                <Route path="/blog" element={<BlogPage />} />
                <Route path="/blog/:slug" element={<BlogPostPage />} />
                <Route path="/careers" element={<CareersPage />} />
                <Route path="/press" element={<PressKitPage />} />
                <Route path="/docs" element={<DocsPage />} />
                <Route path="/help" element={<HelpCenterPage />} />
                <Route path="/api-reference" element={<ApiPage />} />
                <Route path="/community" element={<CommunityPage />} />
                <Route path="/privacy" element={<PrivacyPage />} />
                <Route path="/terms" element={<TermsPage />} />
                <Route path="/trust" element={<TrustPage />} />
                <Route path="/changelog" element={<ChangelogPage />} />
                <Route path="/docs/api" element={<ApiDocsPage />} />
                <Route path="/security" element={<SecurityPage />} />
      <Route
        path="/cortex"
        element={
          <ErrorBoundary>
            <Suspense fallback={<PageLoading />}>
              <CortexFacePage />
            </Suspense>
          </ErrorBoundary>
        }
      />
      <Route
        path="/cortex/chat"
        element={
          <ErrorBoundary>
            <Suspense fallback={<PageLoading />}>
              <CortexDemo />
            </Suspense>
          </ErrorBoundary>
        }
      />
      <Route
        path="/cortex/visualizer"
        element={
          <ErrorBoundary>
            <Suspense fallback={<PageLoading />}>
              <CortexVisualizerPage />
            </Suspense>
          </ErrorBoundary>
        }
      />
      <Route
        path="/visualizer"
        element={<Navigate to="/cortex/visualizer" replace />}
      />
      <Route
        path="/cortex/teleprompter"
        element={
          <ErrorBoundary>
            <Suspense fallback={<PageLoading />}>
              <CortexMeetingTeleprompter standalone={true} />
            </Suspense>
          </ErrorBoundary>
        }
      />
      <Route
        path="/cortex/mobile"
        element={
          <ErrorBoundary>
            <Suspense fallback={<PageLoading />}>
              <CortexMobileCompanion />
            </Suspense>
          </ErrorBoundary>
        }
      />
                {/* Local companion shell (bridge :5212). Not production marketing. */}
                <Route
                  path="/cortana"
                  element={
                    <Suspense fallback={<PageLoading />}>
                      <CortanaPage />
                    </Suspense>
                  }
                />

                {/* Auth routes — lightweight */}
                <Route path="/login" element={<LoginPage />} />
                <Route path="/signup" element={<SignupPage />} />
                <Route path="/auth" element={<LoginPage />} />
                <Route path="/logout" element={<LogoutPage />} />
                <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                <Route path="/auth/callback" element={<AuthCallbackPage />} />
                <Route path="/oauth-callback" element={<OAuthCallbackPage />} />

                {/* ── Dashboard routes — pathless layout + Outlet (same tree as marketing/auth) */}
                <Route element={<DashboardShell />}>
                  <Route path="dashboard" element={<ProtectedRoute><DashboardPage /></ProtectedRoute>} />
                  <Route path="tasks" element={<ProtectedRoute><TasksGoalsPage /></ProtectedRoute>} />
                  <Route path="calendar" element={
                    <ProtectedRoute><ErrorBoundary><CalendarEventsPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  <Route path="financials" element={
                    <ProtectedRoute><ErrorBoundary><FinancialsPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  <Route path="email" element={
                    <ProtectedRoute><ErrorBoundary><EmailHubPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  {/* /library moved to /settings?tab=files (see redirect below). Kept import for SettingsPage embed. */}
                  <Route
                    path="ai"
                    element={
                      <ProtectedRoute>
                        <AiPageChromeProvider>
                          <AppAIPage />
                        </AiPageChromeProvider>
                      </ProtectedRoute>
                    }
                  />
                  <Route path="energy" element={<ProtectedRoute><EnergyFocusPage /></ProtectedRoute>} />
                  <Route path="resonance-engine" element={<ProtectedRoute><ResonanceEnginePage /></ProtectedRoute>} />
                  <Route path="brain" element={<ProtectedRoute><SecondBrainPage /></ProtectedRoute>} />
                  <Route path="team" element={
                    <ProtectedRoute><ErrorBoundary><TeamCollaborationPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  <Route path="analytics" element={
                    <ProtectedRoute><ErrorBoundary><AnalyticsInsightsPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  <Route path="gaming" element={<ProtectedRoute><GamificationHubPage /></ProtectedRoute>} />
                  <Route path="gaming-v2" element={<ProtectedRoute><GamificationHubPageV2 /></ProtectedRoute>} />
                  <Route path="integrations" element={
                    <ProtectedRoute><ErrorBoundary><IntegrationsPage /></ErrorBoundary></ProtectedRoute>
                  } />
                  <Route path="enterprise" element={<ProtectedRoute><EnterpriseToolsPage /></ProtectedRoute>} />
                  <Route path="scripts-templates" element={<ProtectedRoute><ScriptsTemplatesPage /></ProtectedRoute>} />
                  <Route path="team-scripts" element={<ProtectedRoute><TeamScriptsPage /></ProtectedRoute>} />
                  <Route path="settings" element={
                    <ProtectedRoute><SettingsPage /></ProtectedRoute>
                  } />
                  <Route path="onboarding" element={<ProtectedRoute><OnboardingPage /></ProtectedRoute>} />
          <Route path="onboarding-v2" element={<ProtectedRoute><RapidOnboardingFlow /></ProtectedRoute>} />
          <Route path="resonance-report" element={<ProtectedRoute><ResonanceWeeklyReport /></ProtectedRoute>} />
          <Route path="team-energy" element={<ProtectedRoute><TeamEnergyDashboard /></ProtectedRoute>} />
          <Route path="share" element={<ProtectedRoute><ResonanceShareCard /></ProtectedRoute>} />
                  <Route path="permission-testing" element={<PermissionTestingDashboard />} />
                  <Route path="design-system" element={<DesignSystemShowcase />} />
                  <Route path="showcase/progress" element={<ProgressAnimationShowcase />} />
                  <Route path="showcase/profile-menu" element={<ProfileMenuExample />} />
                  <Route path="showcase/event-task-system" element={<EventTaskSystemDemo />} />

                  <Route path="app" element={<AppLayout><AppDashboardPage /></AppLayout>} />
                  <Route path="app/tasks" element={<AppLayout><AppTasksPage /></AppLayout>} />
                  <Route path="app/calendar" element={<AppLayout><AppCalendarPage /></AppLayout>} />
                  <Route path="app/ai-assistant" element={<AppLayout><AppAIPage /></AppLayout>} />
                  <Route path="app/financial" element={<AppLayout><AppFinancialPage /></AppLayout>} />
                  <Route path="app/settings" element={<AppLayout><AppSettingsPage /></AppLayout>} />
                  <Route path="app/profile" element={<AppLayout><AppProfilePage /></AppLayout>} />
                  <Route path="app/google-calendar" element={<AppLayout><AppCalendarPage /></AppLayout>} />

                  <Route path="dashboard/lucid" element={<ProtectedRoute><LucidDashboardPage /></ProtectedRoute>} />
                  <Route path="dashboard/brain" element={<Navigate to="/dashboard/lucid" replace />} />
                  <Route path="dashboard/tasks" element={<Navigate to="/tasks" replace />} />
                  <Route path="dashboard/calendar" element={<Navigate to="/calendar" replace />} />
                  <Route path="dashboard/analytics" element={<Navigate to="/analytics" replace />} />
                  <Route path="dashboard/resonance" element={<Navigate to="/resonance-engine" replace />} />
                  <Route path="dashboard/ai-assistant" element={<Navigate to="/ai" replace />} />
                  <Route path="dashboard/team" element={<Navigate to="/team" replace />} />
                  <Route path="dashboard/integrations" element={<Navigate to="/integrations" replace />} />
                  <Route path="dashboard/scripts" element={<Navigate to="/scripts-templates" replace />} />
                  <Route path="dashboard/settings" element={<Navigate to="/settings" replace />} />
                  <Route path="dashboard/library" element={<Navigate to="/settings?tab=files" replace />} />
                  <Route path="library" element={<Navigate to="/settings?tab=files" replace />} />
                  <Route path="dashboard/gamification" element={<Navigate to="/gaming" replace />} />
                  <Route path="dashboard/enterprise" element={<Navigate to="/enterprise" replace />} />
                  <Route path="agents" element={<Navigate to="/ai" replace />} />

                  <Route path="all-features" element={<Navigate to="/features" replace />} />
                </Route>

                {/* Catch-all must stay here (sibling of /login, not child of pathless DashboardShell) */}
                <Route path="*" element={<DashboardCatchAll />} />
              </Routes>
            </Suspense>
          </ParticleTransitionProvider>
        </NexusVoiceCallProvider>
      </Router>
      </UserProfileProvider>
    </AuthProvider>
  );
}

export default function App() {
  return <AppContent />;
}
