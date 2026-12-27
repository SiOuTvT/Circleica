import "next-auth"
import "next-auth/jwt"

declare module "next-auth" {
  interface User {
    avatarFrame?: string
    role?: string
  }

  interface Session {
    user: {
      id: string
      name: string
      email: string
      image: string | null
      avatarFrame: string
      role: string
    }
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id?: string
    avatarFrame?: string
    /** 签发时的 tokenVersion；与服务端失配即吊销会话 */
    version?: number
    /** 签发时是否已封禁（正常签发恒 false） */
    banned?: boolean
  }
}
