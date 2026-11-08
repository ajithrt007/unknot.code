Flow.Branches(2);

internal abstract class Flow
{
    public static int Branches(int value)
    {
        if (value > 0)
        {
            if (value > 10) Helper();
            else Helper(1);
        }
        else Helper(2);
        Helper(3);
        return value;
    }

    public static bool ShortCircuit(int value) => value > 0 && Check(value);

    public static int StraightLine(int value)
    {
        var total = value + 1;
        Helper(total);
        total += 2;
        Helper();
        return total;
    }
    public static bool Either(int value) => value < 0 || Check(value);
    private static bool Check(int value) => value == 1;
    private static void Helper() { }
    private static void Helper(int value) { }
    public abstract void Bodyless();

    public static int Cases(int value)
    {
        switch (value)
        {
            case 0: Helper(); break;
            case > 3 when value < 10: Helper(1); break;
            default: Helper(2); break;
        }
        return value;
    }

    public static int Loops(int value, int[] values)
    {
        while (value > 0)
        {
            value--;
            if (value == 2) continue;
            if (value == 1) break;
            Helper();
        }
        for (int i = 0; i < value; i++) Helper(i);
        do { value++; } while (value < 0);
        foreach (var item in values) Helper(item);
        return value;
    }

    public static int EarlyReturn(int value)
    {
        if (value < 0) return -1;
        return 1;
    }

    public static int NestedLoops(int count)
    {
        for (int i = 0; i < 2; i++)
        {
            while (count > 0) count--;
        }
        return count;
    }

    public static int WhileShortCircuit(int value)
    {
        while (value > 0 && Check(value))
        {
            Helper(value);
            value--;
        }
        return value;
    }

    public static int ForeachExit(IEnumerable<int> values, int stop)
    {
        foreach (var item in values)
        {
            if (item == stop) return item;
            if (item < 0) break;
            Helper(item);
        }
        return 0;
    }

    public static void Throws(int value)
    {
        if (value < 0) throw new InvalidOperationException();
        Helper();
    }

    public static void TryFinally()
    {
        try { Helper(); }
        finally { Helper(1); }
    }

    public static int TryCatch(int value)
    {
        try
        {
            if (value < 0) throw new ArgumentException();
            Helper(value);
        }
        catch (ArgumentException error)
        {
            if (error.Message.Length > 0) Helper(1);
            else Helper(2);
        }
        return value;
    }

    public static int FilteredCatch(int value)
    {
        try { Helper(value); }
        catch (InvalidOperationException) when (value > 0) { Helper(1); }
        catch (Exception) { Helper(2); }
        return value;
    }

    public static int TryFinallyReturn(int value)
    {
        try
        {
            if (value < 0) return -1;
            Helper(value);
            return 1;
        }
        finally { Helper(3); }
    }

    public static int NestedTry(int value)
    {
        try
        {
            try { throw new InvalidOperationException(); }
            catch (ArgumentException) { Helper(1); }
        }
        catch (Exception) { Helper(2); }
        finally { Helper(3); }
        return value;
    }

    public static void Rethrow()
    {
        try
        {
            try { Helper(); }
            catch (InvalidOperationException) { throw; }
        }
        catch (Exception) { Helper(2); }
    }

    public static void ExceptionInFinally()
    {
        try
        {
            try { Helper(); }
            finally { throw new InvalidOperationException(); }
        }
        catch (InvalidOperationException) { Helper(2); }
    }

    public static void EmptyCatch()
    {
        try { Helper(); }
        catch { }
    }

    public static int UsingDeclaration(int value)
    {
        using var stream = new System.IO.MemoryStream();
        if (value < 0) return -1;
        Helper(value);
        return 1;
    }

    public static void UsingStatement(int value)
    {
        using (var stream = new System.IO.MemoryStream())
        {
            if (value < 0) throw new ArgumentException();
            Helper(value);
        }
        Helper(3);
    }

    public static int NestedUsing(int value)
    {
        using var outer = new System.IO.MemoryStream();
        using var inner = new System.IO.MemoryStream();
        if (value < 0) return -1;
        return value;
    }

    public static void UnsupportedLock()
    {
        lock (typeof(Flow)) { Helper(); }
    }

    public static Func<int> Deferred() => () => { try { return 1; } finally { Helper(); } };
    public static int NestedFunction() { int Local() { try { return 1; } finally { Helper(); } } return Local(); }
}
