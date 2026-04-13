export interface PaginationOptions {
  page?: number;   // 1-based, default 1
  limit?: number;  // default 20, max 100
  sortBy?: string;
  sortOrder?: 'ASC' | 'DESC';
}
