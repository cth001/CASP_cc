import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { RbacService } from '../rbac.service';

const mockQuery = jest.fn();
const mockDb = { query: mockQuery } as never;

const TRADER_ROLE = { id: 'role-trader', name: 'TRADER', is_internal: true, description: null, created_at: '2026-01-01' };
const CUSTOMER_ROLE = { id: 'role-customer', name: 'CUSTOMER', is_internal: false, description: null, created_at: '2026-01-01' };

describe('RbacService', () => {
  let service: RbacService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RbacService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
      ],
    }).compile();

    service = module.get<RbacService>(RbacService);
  });

  // ── listRoles ──────────────────────────────────────────────────────────────

  describe('listRoles', () => {
    it('returns all roles', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [TRADER_ROLE, CUSTOMER_ROLE] });
      const roles = await service.listRoles();
      expect(roles).toHaveLength(2);
      expect(roles[0].name).toBe('TRADER');
    });
  });

  // ── assignRole ─────────────────────────────────────────────────────────────

  describe('assignRole', () => {
    it('assigns a role to a user', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] }) // findRoleByName
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'user-1', status: 'ACTIVE' }] }) // user check
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // existing check
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // INSERT

      await expect(
        service.assignRole({ userId: 'user-1', roleName: 'TRADER' }, 'admin-id'),
      ).resolves.not.toThrow();
    });

    it('throws NotFoundException for unknown role', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(
        service.assignRole({ userId: 'user-1', roleName: 'NONEXISTENT' }, 'admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException when user already has the role', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'user-1', status: 'ACTIVE' }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'existing' }] }); // already assigned

      await expect(
        service.assignRole({ userId: 'user-1', roleName: 'TRADER' }, 'admin'),
      ).rejects.toThrow(ConflictException);
    });

    it('throws ForbiddenException for CLOSED user', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'user-1', status: 'CLOSED' }] });

      await expect(
        service.assignRole({ userId: 'user-1', roleName: 'TRADER' }, 'admin'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // ── revokeRole ─────────────────────────────────────────────────────────────

  describe('revokeRole', () => {
    it('revokes a role from a user', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] }) // findRoleByName
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // UPDATE

      await expect(
        service.revokeRole({ userId: 'user-1', roleName: 'TRADER' }, 'admin'),
      ).resolves.not.toThrow();
    });

    it('throws NotFoundException when user does not have the role', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no row updated

      await expect(
        service.revokeRole({ userId: 'user-1', roleName: 'TRADER' }, 'admin'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ── updateUserPermissionFlags ──────────────────────────────────────────────

  describe('updateUserPermissionFlags', () => {
    it('updates canTrade and canWithdraw', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      const result = await service.updateUserPermissionFlags(
        { userId: 'user-1', canTrade: true, canWithdraw: true },
        'admin',
      );
      expect(result.message).toBe('Permission flags updated');
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('can_trade');
      expect(sql).toContain('can_withdraw');
    });

    it('returns no-op message when nothing requested', async () => {
      const result = await service.updateUserPermissionFlags({ userId: 'user-1' }, 'admin');
      expect(result.message).toBe('No changes requested');
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // ── assignPermissionsToRole ────────────────────────────────────────────────

  describe('assignPermissionsToRole', () => {
    it('assigns permissions to a role', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] }) // findRoleByName
        .mockResolvedValueOnce({
          rowCount: 2,
          rows: [
            { id: 'perm-1', code: 'orders:read' },
            { id: 'perm-2', code: 'orders:write' },
          ],
        }) // findPermissions
        .mockResolvedValueOnce({ rowCount: 1 }) // INSERT perm-1
        .mockResolvedValueOnce({ rowCount: 1 }); // INSERT perm-2

      const result = await service.assignPermissionsToRole({
        roleName: 'TRADER',
        permissionCodes: ['orders:read', 'orders:write'],
      });
      expect(result.assigned).toBe(2);
    });

    it('throws NotFoundException for unknown permission codes', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [TRADER_ROLE] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'p1', code: 'orders:read' }] }); // only 1 found

      await expect(
        service.assignPermissionsToRole({
          roleName: 'TRADER',
          permissionCodes: ['orders:read', 'nonexistent:action'],
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
