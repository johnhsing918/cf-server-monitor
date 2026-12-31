import { createRouter, createWebHashHistory } from 'vue-router'
import { isAdminPath, normalizeAdminEntryUrl } from './adminEntryUrl'

// 归一化必须先于 createWebHashHistory()：hash history 在创建时就用当前 URL 快照 base 与初始路由，
// 之后再 replaceState 只改地址栏。放在同一模块内执行，避免依赖 import 的求值顺序。
normalizeAdminEntryUrl()

const routes = [
  {
    path: '/',
    name: 'Dashboard',
    component: () => import('../views/Dashboard.vue')
  },
  {
    path: '/admin',
    name: 'Admin',
    component: () => import('../views/admin/index.vue')
  },
  {
    path: '/server/:id',
    name: 'Server',
    component: () => import('../views/ServerDetail.vue')
  },
  {
    // Unknown hash routes must not render a blank page.
    path: '/:pathMatch(.*)*',
    redirect: () => (isAdminPath() ? '/admin' : '/')
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    return to.path === from.path ? false : { top: 0 }
  }
})

// /admin pathname must always render admin, even if the hash was
// changed to a dashboard route after load (history race guard).
router.beforeEach((to) => {
  if (isAdminPath() && to.path !== '/admin') return { path: '/admin', replace: true }
  return true
})

export default router
