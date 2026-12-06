// 홈 화면 설치 조건을 맞추기 위한 서비스 워커. 저장(캐시)은 하지 않고 네트워크로 그대로 보냄
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
