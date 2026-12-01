export const SOCKET_OPTIONS = {
  path: '/api/socket.io',
  transports: ['websocket']
};

export const SOCKET_URL = (process.env.REACT_APP_SOCKET_URL || '').trim() || undefined;
