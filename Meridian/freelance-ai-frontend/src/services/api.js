import axios from 'axios';

/**
 * Axios client.
 *
 * WHAT CHANGED AND WHY
 *
 * baseURL was hardcoded to 'http://localhost:5000/api'. That made the Vite dev
 * proxy in vite.config.js dead configuration — every request went straight to
 * port 5000 and relied on CORS — and it meant the app could never be deployed
 * anywhere without editing source. It now reads VITE_API_URL, defaulting to
 * '/api' so the proxy is actually used in development.
 */

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  headers: { 'Content-Type': 'application/json' },
  timeout: 30000,
});

// Attach the JWT to every request.
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('meridian_token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// REQ-2.6: clear the session and return to Login on a 401.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;

    if (status === 401) {
      localStorage.removeItem('meridian_token');
      localStorage.removeItem('meridian_user');

      const path = window.location.pathname;
      const publicPaths = ['/login', '/register', '/forgot-password'];
      if (!publicPaths.includes(path)) {
        window.location.href = '/login';
      }
    }

    return Promise.reject(error);
  }
);

/**
 * Pulls a usable message out of an axios error.
 *
 * Added because the pages were showing raw `error.message` ("Request failed
 * with status code 429"), which hides the message the API actually sent — the
 * rate-limit and OTP-attempt messages are the ones users need to see.
 */
export function apiErrorMessage(error, fallback = 'Something went wrong. Please try again.') {
  if (error.response?.data?.message) return error.response.data.message;
  if (error.code === 'ECONNABORTED') return 'The request timed out. Please try again.';
  if (error.code === 'ERR_NETWORK') {
    return 'Cannot reach the server. Check that the backend is running on port 5000.';
  }
  return fallback;
}

export default api;
