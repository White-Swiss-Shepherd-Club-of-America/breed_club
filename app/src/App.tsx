import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { ClerkProvider } from "@clerk/clerk-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { PageLoadBoundary } from "@/components/PageLoadBoundary";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { HomePage } from "@/pages/HomePage";
import { RegisterPage } from "@/pages/RegisterPage";
import { DashboardPage } from "@/pages/DashboardPage";
import { ApplyPage } from "@/pages/ApplyPage";
import { SettingsPage as UserSettingsPage } from "@/pages/SettingsPage";
import { DirectoryPage } from "@/pages/DirectoryPage";
// AdminDashboard removed — /admin now redirects to /dashboard
import { MembersPage } from "@/pages/admin/MembersPage";
import { HealthTestsPage } from "@/pages/admin/HealthTestsPage";
import { ApprovalsPage } from "@/pages/admin/ApprovalsPage";
import { AdminLittersPage } from "@/pages/admin/AdminLittersPage";
import { OrganizationsPage } from "@/pages/admin/OrganizationsPage";
import { RegistryPage } from "@/pages/RegistryPage";
import { DogCreatePage } from "@/pages/DogCreatePage";
import { DogDetailPage } from "@/pages/DogDetailPage";
import { DogEditPage } from "@/pages/DogEditPage";
import { HealthPage } from "@/pages/HealthPage";
import { HealthClearancesPage } from "@/pages/HealthClearancesPage";
import { HealthSelectPage } from "@/pages/HealthSelectPage";
import { LittersPage } from "@/pages/LittersPage";
import { LitterCreatePage } from "@/pages/LitterCreatePage";
import { LitterDetailPage } from "@/pages/LitterDetailPage";
import { AnnouncementsPage } from "@/pages/AnnouncementsPage";
import { PublicApplyPage } from "@/pages/PublicApplyPage";
import { HealthStatsPage } from "@/pages/HealthStatsPage";
import { NotFoundPage } from "@/pages/NotFoundPage";
import { EmbedApplyPage } from "@/pages/EmbedApplyPage";
import { SettingsPage as AdminSettingsPage } from "@/pages/admin/SettingsPage";
import { AcceptInvitationPage } from "@/pages/AcceptInvitationPage";
import { VotingTiersPage } from "@/pages/admin/VotingTiersPage";
import { ElectionsPage } from "@/pages/admin/ElectionsPage";
import { ElectionDetailPage } from "@/pages/admin/ElectionDetailPage";
import { VotingPage } from "@/pages/VotingPage";
import { ElectionVotePage } from "@/pages/ElectionVotePage";
import { ElectionResultsPage } from "@/pages/ElectionResultsPage";
import { MyAdsPage } from "@/pages/MyAdsPage";
import { AdsApprovalPage } from "@/pages/admin/AdsApprovalPage";
import { ParentageReviewPage } from "@/features/genetics/ParentageReviewPage";

// Loaded on its own: the 3D library is large and only this page needs it.
const GeneticMapPage = lazy(() =>
  import("@/features/genetics/GeneticMapPage").then((m) => ({ default: m.GeneticMapPage }))
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000, // 5 minutes
      retry: 1,
    },
  },
});

const CLERK_PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

if (!CLERK_PUBLISHABLE_KEY) {
  throw new Error("Missing VITE_CLERK_PUBLISHABLE_KEY environment variable");
}

export function App() {
  return (
    <ClerkProvider publishableKey={CLERK_PUBLISHABLE_KEY}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            {/* Embed route — no Layout, no auth */}
            <Route path="/embed/apply" element={<EmbedApplyPage />} />

            <Route element={<Layout />}>
              <Route path="/" element={<HomePage />} />
              <Route path="/directory" element={<DirectoryPage />} />
              <Route path="/announcements" element={<AnnouncementsPage />} />
              <Route path="/public/apply" element={<PublicApplyPage />} />
              <Route path="/accept-invitation" element={<AcceptInvitationPage />} />
              <Route
                path="/register"
                element={
                  <ProtectedRoute>
                    <RegisterPage />
                  </ProtectedRoute>
                }
              />
              <Route path="/dashboard" element={<Navigate to="/" replace />} />
              <Route
                path="/apply"
                element={
                  <ProtectedRoute>
                    <ApplyPage />
                  </ProtectedRoute>
                }
              />
              <Route path="/profile" element={<Navigate to="/settings" replace />} />
              <Route
                path="/settings"
                element={
                  <ProtectedRoute>
                    <UserSettingsPage />
                  </ProtectedRoute>
                }
              />
              <Route path="/admin" element={<Navigate to="/" replace />} />
              <Route
                path="/admin/members"
                element={
                  <ProtectedRoute minLevel={100}>
                    <MembersPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/approvals"
                element={
                  <ProtectedRoute minLevel={20}>
                    <ApprovalsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/litters"
                element={
                  <ProtectedRoute minLevel={20}>
                    <AdminLittersPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/parentage"
                element={
                  <ProtectedRoute minLevel={20} flag="can_view_genetics">
                    <ParentageReviewPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/health-tests"
                element={
                  <ProtectedRoute minLevel={100}>
                    <HealthTestsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/organizations"
                element={
                  <ProtectedRoute minLevel={100}>
                    <OrganizationsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/settings"
                element={
                  <ProtectedRoute minLevel={100}>
                    <AdminSettingsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/voting-tiers"
                element={
                  <ProtectedRoute minLevel={100}>
                    <VotingTiersPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/elections"
                element={
                  <ProtectedRoute minLevel={100}>
                    <ElectionsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/elections/:id"
                element={
                  <ProtectedRoute minLevel={100}>
                    <ElectionDetailPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/voting"
                element={
                  <ProtectedRoute minLevel={20}>
                    <VotingPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/voting/:id"
                element={
                  <ProtectedRoute minLevel={20}>
                    <ElectionVotePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/voting/:id/results"
                element={
                  <ProtectedRoute minLevel={20}>
                    <ElectionResultsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/registry"
                element={
                  <ProtectedRoute minLevel={20}>
                    <RegistryPage />
                  </ProtectedRoute>
                }
              />
              <Route path="/search" element={<Navigate to="/registry" replace />} />
              <Route
                path="/health-stats"
                element={
                  <ProtectedRoute minLevel={20}>
                    <HealthStatsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/genetic-map"
                element={
                  <ProtectedRoute minLevel={20}>
                    <PageLoadBoundary message="The genetic map didn't load.">
                      <Suspense fallback={<p className="text-sm text-gray-600">Loading…</p>}>
                        <GeneticMapPage />
                      </Suspense>
                    </PageLoadBoundary>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/dogs/register"
                element={
                  <ProtectedRoute minLevel={1}>
                    <DogCreatePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/dogs/:id"
                element={
                  <ProtectedRoute minLevel={1}>
                    <DogDetailPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/dogs/:id/edit"
                element={
                  <ProtectedRoute minLevel={20} flag="can_manage_registry">
                    <DogEditPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/health"
                element={
                  <ProtectedRoute minLevel={1}>
                    <HealthSelectPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/health/clearances"
                element={
                  <ProtectedRoute minLevel={1}>
                    <HealthClearancesPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/health/:dogId"
                element={
                  <ProtectedRoute minLevel={1}>
                    <HealthPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/my-ads"
                element={
                  <ProtectedRoute minLevel={20} flag="is_breeder">
                    <MyAdsPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/ads"
                element={
                  <ProtectedRoute minLevel={20} flag="can_approve_ads">
                    <AdsApprovalPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/litters"
                element={
                  <ProtectedRoute minLevel={20} flag="is_breeder">
                    <LittersPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/litters/new"
                element={
                  <ProtectedRoute minLevel={20} flag="is_breeder">
                    <LitterCreatePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/litters/:id"
                element={
                  <ProtectedRoute minLevel={20} flag="is_breeder">
                    <LitterDetailPage />
                  </ProtectedRoute>
                }
              />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </ClerkProvider>
  );
}
