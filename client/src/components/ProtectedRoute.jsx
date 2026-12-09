import React, { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Network } from 'lucide-react';
import { authApi } from '../api/auth';

export default function ProtectedRoute({ children }) {
    const [status, setStatus] = useState('loading');
    const location = useLocation();

    useEffect(() => {
        authApi.getMe()
            .then(() => setStatus('auth'))
            .catch(() => setStatus('unauth'));
    }, []);

    if (status === 'loading') {
        return (
            <div className="app-loading" role="status" aria-label="Verifying access">
                <span className="loading-mark"><Network size={20} /></span>
                <span className="loading-message">Verifying access…</span>
            </div>
        );
    }

    if (status === 'unauth') return <Navigate to="/login" replace state={{ from: location }} />;
    return children;
}
