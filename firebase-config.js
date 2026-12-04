// ============================================================
// Firebase 配置 —— 项目 zhui-fan（已填入真实配置）
// 如需更换项目，从 Firebase 控制台 → 项目设置 → 你的应用 → SDK 设置和配置 获取。
// ============================================================
window.FIREBASE_CONFIG = {
  apiKey: "AIzaSyAoaW9rFmRlTfSoe3YAkR5D19e2QgTo87o",
  authDomain: "zhui-fan.firebaseapp.com",
  projectId: "zhui-fan",
  storageBucket: "zhui-fan.firebasestorage.app",
  messagingSenderId: "1088530364712",
  appId: "1:1088530364712:web:732e6a6d6bbdc421df781d"
};

// 应用主人（唯一可以新增 / 编辑 / 删除 / 导入数据和导出 Excel 的账号）的 Firebase UID。
// 其他人——包括登录了其他 Google 账号的人——只能只读浏览图鉴和统计，
// 应用内不会向他们提供任何修改入口（Firestore 规则也会在服务端拒绝其写入）。
window.OWNER_UID = "hwnAnpbMykhuHF3MqV6LtSkZXtt1";
