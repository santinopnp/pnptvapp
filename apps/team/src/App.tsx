import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { RoleGuard } from './components/RoleGuard';
import { AppShell } from './components/AppShell';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { AgentChat } from './pages/AgentChat';
import { GroupChat } from './pages/GroupChat';
import { DirectMessages } from './pages/DirectMessages';
import { Approvals } from './pages/Approvals';

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />

          <Route
            path="/dashboard"
            element={
              <RoleGuard>
                <AppShell>
                  <Dashboard />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route
            path="/agent"
            element={
              <RoleGuard>
                <AppShell fullHeight>
                  <AgentChat />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route
            path="/groups/:slug"
            element={
              <RoleGuard>
                <AppShell fullHeight>
                  <GroupChat />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route
            path="/dms"
            element={
              <RoleGuard>
                <AppShell fullHeight>
                  <DirectMessages />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route
            path="/dms/:userId"
            element={
              <RoleGuard>
                <AppShell fullHeight>
                  <DirectMessages />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route
            path="/approvals"
            element={
              <RoleGuard allowedRoles={['admin', 'marketing', 'social']}>
                <AppShell>
                  <Approvals />
                </AppShell>
              </RoleGuard>
            }
          />

          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
