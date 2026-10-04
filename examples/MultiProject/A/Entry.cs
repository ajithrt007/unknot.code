namespace Client
{
    public static class Entry
    {
        public static int Run() => new Library.Work().Get();
    }
}
namespace Same
{
    public static class Duplicate
    {
        public static int Ping() => 1;
    }
}
#if NET8_0
public static class OtherFramework
{
    public static int NotIndexed() => 8;
}
#endif
