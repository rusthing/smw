/**
 * 账号字段的统一前端校验。
 *
 * 用户管理（新建 / 编辑）和个人中心（修改资料）必须同一套规则、同一句文案：
 * 以前两边各写一份正则，个人页干脆没有校验，填错了要等后端报错。
 * 约定：空值返回 null（「不填」由调用方决定是否必填），不通过返回可展示的中文文案。
 */

/** 手机号：11 位数字、以 1 开头（与后端登录标识的判定一致）。 */
export const MOBILE_PATTERN = /^1\d{10}$/;
/** 邮箱：不追求 RFC 全集，挡住明显写错的地址即可，最终以后端校验为准。 */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const MOBILE_ERROR = "手机号需为 11 位数字，且以 1 开头";
export const EMAIL_ERROR = "邮箱格式不正确";

export function validateMobile(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  return MOBILE_PATTERN.test(text) ? null : MOBILE_ERROR;
}

export function validateEmail(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  return EMAIL_PATTERN.test(text) ? null : EMAIL_ERROR;
}