import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { RoleGuard } from './components/RoleGuard';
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
                <Dashboard />
              </RoleGuard>
            }
          />
          <Route
            path="/agent"
            element={
              <RoleGuard>
                <AgentChat />
              </RoleGuard>
            }
          />
          <Route
            path="/groups/:slug"
            element={
              <RoleGuard>
                <GroupChat />
              </RoleGuard>
            }
          />
          <Route
            path="/dms"
            element={
              <RoleGuard>
                <DirectMessages />
              </RoleGuard>
            }
          />
          <Route
            path="/dms/:userId"
            element={
              <RoleGuard>
                <DirectMessages />
              </RoleGuard>
            }
          />
          <Route
            path="/approvals"
            element={
              <RoleGuard allowedRoles={['admin', 'marketing', 'social']}>
                <Approvals />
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
